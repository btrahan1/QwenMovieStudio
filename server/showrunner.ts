/**
 * Showrunner API ("Prompt -> Book -> BartFlix").
 *
 * - POST /api/showrunner/pitch         -> Generates Master Series Cast Bible + N-chapter Outline
 * - POST /api/showrunner/write-chapter -> Writes Chapter_XX.md to C:\Projects\Books\<Book>\manuscript\
 *                                         with rolling "Previously On..." continuity memory
 */
import { Router } from 'express';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { VOICE_INFO } from './tts.js';
import { sanitizeIdentity, saveSeriesBible, slugifySeries, stableSeedForCharacter, type SeriesCastMember } from './series.js';

const LLM_URL = process.env.LLM_URL ?? 'http://localhost:8081/v1';
const LLM_MODEL = process.env.LLM_MODEL ?? 'qwen4-35b-a3b';
const LLM_API_KEY = process.env.LLM_API_KEY ?? '';
const BOOKS_ROOT = process.env.BOOKS_ROOT ?? 'C:\\Projects\\Books';

export interface ChapterOutline {
  number: number;
  title: string;
  summary: string;
  keyScene: string;
  cliffhanger: string;
}

export interface SeasonPitch {
  title: string;
  slug: string;
  bookDir: string;
  logline: string;
  visualStyle: string;
  cast: SeriesCastMember[];
  chapters: ChapterOutline[];
}

function stripFences(text: string): string {
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  if (!s.startsWith('{')) {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) s = s.slice(start, end + 1);
  }
  return s;
}

function safeFolderName(title: string): string {
  const clean = title
    .replace(/[^a-zA-Z0-9\s_-]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 48);
  return clean || 'AI_Series';
}

async function callShowrunnerLlm(
  messages: Array<{ role: string; content: string }>,
  opts: { json?: boolean; maxTokens?: number; temperature?: number } = {}
): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 300_000);
  try {
    const res = await fetch(`${LLM_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(LLM_API_KEY ? { Authorization: `Bearer ${LLM_API_KEY}` } : {}),
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: LLM_MODEL,
        temperature: opts.temperature ?? 0.85,
        max_tokens: opts.maxTokens ?? 8192,
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
        messages,
      }),
    });
    if (!res.ok) throw new Error(`llama-server HTTP ${res.status}`);
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error('llama-server returned empty content');
    return content;
  } finally {
    clearTimeout(timeout);
  }
}

export function createShowrunnerRouter(): Router {
  const router = Router();

  // Step 1: Pitch a complete Season Bible (locked cast + voices + N-chapter outline)
  router.post('/pitch', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
    const numChapters = Math.max(1, Math.min(40, Math.floor(Number(body.numChapters ?? body.chapters) || 10)));
    const wordsPerChapter = Math.max(400, Math.min(2500, Math.floor(Number(body.wordsPerChapter) || 1000)));

    if (!prompt) {
      res.status(400).json({ error: 'Please enter a story prompt / mashup first.' });
      return;
    }

    const voiceList = VOICE_INFO.map((v) => `${v.id} (${v.label}, ${v.accent} ${v.gender})`).join(', ');

    const systemPrompt = [
      'You are an award-winning TV Showrunner & Bestselling Fiction Architect.',
      'Given a user story mashup/premise, design a cohesive, binge-worthy multi-chapter book & animated series.',
      'Output ONLY a single valid JSON object with this EXACT schema:',
      '{',
      '  "title": "Punchy original series title",',
      '  "logline": "One-sentence irresistible hook",',
      '  "visualStyle": "Visual vibe & color palette for every episode",',
      '  "cast": [',
      '    {',
      '      "id": "narrator",',
      '      "name": "Narrator",',
      '      "character": "avatar_c",',
      '      "voice": "bm_george",',
      '      "identity": "cinematic storyteller",',
      '      "isNarrator": true',
      '    },',
      '    {',
      '      "id": "hero",',
      '      "name": "Full Character Name",',
      '      "character": "avatar_c",',
      '      "voice": "am_adam",',
      '      "identity": "28-year-old lean human male, sharp jawline, green eyes, messy dark brown hair, crooked grin",',
      '      "defaultOutfit": "dark leather jacket, worn boots, silver pendant"',
      '    }',
      '  ],',
      '  "chapters": [',
      '    {',
      '      "number": 1,',
      '      "title": "Punchy Chapter Title",',
      '      "summary": "2-3 sentence plot beat summary with conflict & humor/tension",',
      '      "keyScene": "The unforgettable visual centerpiece scene of this chapter",',
      '      "cliffhanger": "Sharp closing hook that makes the viewer hit Next Episode"',
      '    }',
      '  ]',
      '}',
      '',
      'RULES:',
      `- Create EXACTLY ${numChapters} chapters numbered 1..${numChapters} forming a COMPLETE, self-contained story arc that fits cleanly inside ${numChapters} chapters (Beginning -> Escalation -> Climax -> Satisfying Resolution).`,
      `- CRITICAL: Chapter ${numChapters} is the FINALE — it MUST completely resolve the main plot, defeat the antagonist or answer the central question, and deliver a clear, satisfying ending! NEVER leave the story unfinished at Chapter ${numChapters}.`,
      `- Include "narrator" + 3 to 4 focused, essential main characters in "cast" (do NOT pad the cast with random 1-line side characters!).`,
      `- Valid Kokoro voices: ${voiceList}. Give EVERY character a distinct, well-matched voice!`,
      '- Make the plot crystal clear, concrete, vivid, and full of sharp natural dialogue (never vague poetry or generic AI clichés!).',
    ].join('\n');

    const userPrompt = [
      `STORY PREMISE / MASHUP:\n${prompt}`,
      notes ? `\nEXTRA NOTES / VIBE / TWISTS:\n${notes}` : '',
      `\nTarget Length: ${numChapters} chapters (~${wordsPerChapter} words each).`,
      'Return ONLY the valid JSON object.',
    ].filter(Boolean).join('\n');

    try {
      const raw = await callShowrunnerLlm(
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        { json: true, maxTokens: 8192, temperature: 0.85 }
      );

      const parsed = JSON.parse(stripFences(raw)) as Partial<SeasonPitch>;
      const title = (typeof parsed.title === 'string' && parsed.title.trim()) ? parsed.title.trim() : 'Untitled AI Series';
      const slug = slugifySeries(title);
      const bookDir = join(BOOKS_ROOT, safeFolderName(title));

      const rawCast = Array.isArray(parsed.cast) ? parsed.cast : [];
      const cast: SeriesCastMember[] = rawCast.map((c, idx) => {
        const id = (typeof c.id === 'string' && c.id.trim()) ? c.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_') : `char_${idx + 1}`;
        return {
          id,
          name: (typeof c.name === 'string' && c.name.trim()) ? c.name.trim() : id,
          character: (typeof c.character === 'string' && c.character.trim()) ? c.character.trim() : 'avatar_c',
          voice: (typeof c.voice === 'string' && c.voice.trim()) ? c.voice.trim() : 'am_adam',
          identity: (typeof c.identity === 'string' && c.identity.trim()) ? sanitizeIdentity(c.identity) : 'distinctive stylized character',
          ...(typeof c.defaultOutfit === 'string' && c.defaultOutfit.trim() ? { defaultOutfit: c.defaultOutfit.trim() } : {}),
          seed: stableSeedForCharacter(slug, id),
          ...(c.isNarrator || id === 'narrator' ? { isNarrator: true } : {}),
        };
      });

      const rawChapters = Array.isArray(parsed.chapters) ? parsed.chapters : [];
      const chapters: ChapterOutline[] = rawChapters.map((ch, idx) => ({
        number: typeof ch.number === 'number' ? ch.number : idx + 1,
        title: (typeof ch.title === 'string' && ch.title.trim()) ? ch.title.trim() : `Chapter ${idx + 1}`,
        summary: typeof ch.summary === 'string' ? ch.summary.trim() : '',
        keyScene: typeof ch.keyScene === 'string' ? ch.keyScene.trim() : '',
        cliffhanger: typeof ch.cliffhanger === 'string' ? ch.cliffhanger.trim() : '',
      }));

      // Persist locked Series Cast Bible immediately so every rendered chapter uses it!
      await saveSeriesBible({
        slug,
        title,
        updatedAt: new Date().toISOString(),
        cast,
      });

      // Save outline.json into C:\Projects\Books\<Book>\
      await mkdir(join(bookDir, 'manuscript'), { recursive: true });
      const pitch: SeasonPitch = {
        title,
        slug,
        bookDir,
        logline: typeof parsed.logline === 'string' ? parsed.logline.trim() : '',
        visualStyle: typeof parsed.visualStyle === 'string' ? parsed.visualStyle.trim() : '',
        cast,
        chapters,
      };
      await writeFile(join(bookDir, 'outline.json'), JSON.stringify({ prompt, notes, wordsPerChapter, pitch }, null, 2), 'utf8');

      console.log(`[showrunner] pitched "${title}" (${chapters.length} chapters, ${cast.length} locked cast) -> ${bookDir}`);
      res.json(pitch);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Step 2: Write one full chapter markdown file + rolling recap for the next chapter
  router.post('/write-chapter', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const title = typeof body.title === 'string' ? body.title.trim() : 'AI Series';
    const bookDir = typeof body.bookDir === 'string' ? body.bookDir.trim() : join(BOOKS_ROOT, safeFolderName(title));
    const logline = typeof body.logline === 'string' ? body.logline.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
    const wordsPerChapter = Math.max(400, Math.min(2500, Math.floor(Number(body.wordsPerChapter) || 1000)));
    const previousSummary = typeof body.previousSummary === 'string' ? body.previousSummary.trim() : '';
    const cast = Array.isArray(body.cast) ? (body.cast as SeriesCastMember[]) : [];
    const chapter = (body.chapter ?? {}) as ChapterOutline;
    const chNum = typeof chapter.number === 'number' ? chapter.number : 1;

    const castGuide = cast
      .filter((c) => !c.isNarrator && c.id !== 'narrator')
      .map((c) => `- ${c.name}: ${c.identity}${c.defaultOutfit ? ` (usually wears: ${c.defaultOutfit})` : ''}`)
      .join('\n');

    const systemPrompt = [
      'You are a bestselling, razor-sharp fiction author writing a vivid, dialogue-driven chapter that will ALSO be adapted into an animated WebToon series.',
      `Write approximately ${wordsPerChapter} words of gripping, funny, cinematic prose.`,
      'RULES:',
      `- Start with the markdown heading: # Chapter ${chNum}: ${chapter.title}`,
      '- Heavy on clear, concrete, plot-driven storytelling, natural spoken dialogue, and vivid action — AVOID cryptic metaphors, vague arthouse poetry, or abstract riddles.',
      '- Ground WHO, WHERE, and WHAT IS AT STAKE right from the opening lines, and connect every scene cleanly through Cause -> Action -> Consequence.',
      '- Stay 100% faithful to the character personalities, voices, and ongoing story continuity (stick to the core cast — do not invent random unintroduced characters).',
      '- End on the planned cliffhanger/hook.',
      '- Output ONLY the chapter markdown prose (no meta-commentary or notes).',
    ].join('\n');

    const userPrompt = [
      `SERIES: "${title}"`,
      logline ? `LOGLINE: ${logline}` : '',
      prompt ? `ORIGINAL PREMISE / STYLE: ${prompt}` : '',
      notes ? `EXTRA VIBE / NOTES: ${notes}` : '',
      castGuide ? `\nCAST:\n${castGuide}` : '',
      previousSummary ? `\nPREVIOUSLY ON "${title}":\n${previousSummary}` : '\n(This is Chapter 1 — open with an instant hook!)',
      `\nNOW WRITE CHAPTER ${chNum}: "${chapter.title}"`,
      `Plot Beat: ${chapter.summary}`,
      `Key Visual Scene: ${chapter.keyScene}`,
      `Ending Cliffhanger: ${chapter.cliffhanger}`,
    ].filter(Boolean).join('\n');

    try {
      const chapterMd = (await callShowrunnerLlm(
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        { json: false, maxTokens: Math.min(8192, Math.max(4096, wordsPerChapter * 3 + 1024)), temperature: 0.85 }
      )).trim();

      const manuscriptDir = join(bookDir, 'manuscript');
      await mkdir(manuscriptDir, { recursive: true });
      const fileName = `Chapter_${String(chNum).padStart(2, '0')}.md`;
      const filePath = join(manuscriptDir, fileName);
      await writeFile(filePath, chapterMd, 'utf8');

      // Generate a crisp 2-sentence recap for the next chapter's rolling continuity
      let recap = `Chapter ${chNum} (${chapter.title}): ${chapter.summary}`;
      try {
        const recapRaw = await callShowrunnerLlm(
          [
            { role: 'system', content: 'Summarize what actually happened in this chapter in 2 crisp sentences for story continuity.' },
            { role: 'user', content: chapterMd.slice(0, 6000) },
          ],
          { json: false, maxTokens: 256, temperature: 0.3 }
        );
        if (recapRaw.trim()) recap = `Ch ${chNum} (${chapter.title}): ${recapRaw.trim()}`;
      } catch {
        // fallback to outline summary
      }

      console.log(`[showrunner] wrote ${filePath} (${chapterMd.length} chars)`);
      res.json({ fileName, filePath, chapterNumber: chNum, text: chapterMd, recap });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
