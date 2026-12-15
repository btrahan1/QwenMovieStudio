/**
 * Server-side 2D Overlay renderer (@napi-rs/canvas) matching src/studio/overlay.ts:
 *  1. Viral Kinetic Captions (weighted word timing + yellow active pop + bold dark outline + speaker pill)
 *  2. LitRPG Glowing Blue [SYSTEM] Notification Box
 *  3. Product / Book Cover Showcase Card
 *  4. Branded CTA End Card
 */
import { GlobalFonts, loadImage, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface CaptionState {
  text: string;
  speaker?: string;
  progress: number;
}

export interface CtaState {
  title: string;
  subtitle?: string;
  url?: string;
  badge?: string;
  progress: number;
}

export interface MediaOverlayState {
  imageUrl: string;
  label?: string;
  progress: number;
}

export interface SystemBoxState {
  title?: string;
  body: string;
  progress: number;
}

export interface NewsBannerState {
  station: string;
  anchor: string;
  headline: string;
}

let fontsInitialized = false;

/** Register standard Windows UI/bold fonts so captions match Chrome pixel-for-pixel. */
export function ensureOverlayFonts(): void {
  if (fontsInitialized) return;
  fontsInitialized = true;
  const winFonts = 'C:\\Windows\\Fonts';
  const candidates: Array<[string, string]> = [
    ['segoeui.ttf', 'Segoe UI'],
    ['segoeuib.ttf', 'Segoe UI'],
    ['seguibl.ttf', 'Segoe UI'],
    ['seguisb.ttf', 'Segoe UI'],
    ['impact.ttf', 'Impact'],
    ['arial.ttf', 'Arial'],
    ['arialbd.ttf', 'Arial'],
  ];
  for (const [file, family] of candidates) {
    const p = join(winFonts, file);
    if (existsSync(p)) {
      try {
        GlobalFonts.registerFromPath(p, family);
      } catch {
        // ignore if already registered or unreadable
      }
    }
  }
}

const mediaImgCache = new Map<string, Image>();

/** Preload any media overlay image (data URL or local file path) before the frame loop. */
export async function preloadOverlayMedia(url: string, repoRoot: string): Promise<Image | null> {
  if (!url) return null;
  const cached = mediaImgCache.get(url);
  if (cached) return cached;
  try {
    let source: string | Buffer = url;
    if (url.startsWith('data:')) {
      const idx = url.indexOf(',');
      if (idx > 0) source = Buffer.from(url.slice(idx + 1), 'base64');
    } else if (!/^https?:\/\//i.test(url)) {
      const localPath = join(repoRoot, url.replace(/^\//, '').split('?')[0]);
      if (!existsSync(localPath)) return null;
      source = localPath;
    }
    const img = await loadImage(source);
    mediaImgCache.set(url, img);
    return img;
  } catch {
    return null;
  }
}

function drawRoundedRect(
  ctx: SKRSContext2D,
  x: number, y: number, w: number, h: number, r: number
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

export function drawStudioOverlayServer(
  ctx: SKRSContext2D,
  width: number,
  height: number,
  caption: CaptionState | null,
  cta: CtaState | null,
  enabled = true,
  media: MediaOverlayState | null = null,
  systemBox: SystemBoxState | null = null,
  newsBanner: NewsBannerState | null = null
): void {
  if (!enabled && !cta && !media && !systemBox && !newsBanner) return;

  // ---- 00. TV Broadcast Lower-Third & Top Live Bug (BNN Channel 8) ----
  if (newsBanner && !cta) {
    const pad = Math.round(Math.min(width, height) * 0.032);
    const barH = Math.max(36, Math.round(Math.min(width, height) * 0.058));
    const fontSz = Math.max(15, Math.round(barH * 0.48));

    // Top-left red LIVE + BNN CH 8 station bug + clean headline chyron bar across top
    ctx.save();
    const liveW = Math.round(barH * 2.15);
    const callW = Math.round(barH * 2.65);

    // Red LIVE pill
    ctx.fillStyle = '#dc2626';
    ctx.beginPath();
    ctx.roundRect(pad, pad, liveW, barH, 6);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = `900 ${fontSz}px "Segoe UI", Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('● LIVE', pad + liveW / 2, pad + barH / 2 + 1);

    // Dark navy station callsign
    ctx.fillStyle = 'rgba(11, 18, 36, 0.92)';
    ctx.beginPath();
    ctx.roundRect(pad + liveW + 6, pad, callW, barH, 6);
    ctx.fill();
    ctx.strokeStyle = 'rgba(239, 68, 68, 0.65)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(newsBanner.station, pad + liveW + 6 + callW / 2, pad + barH / 2 + 1);

    // Sleek headline chyron bar extending right (desktop 16:9) or below bug (vertical 9:16)
    const isVert = height > width;
    const hlText = newsBanner.headline.replace(/^BNN:\s*/i, '').toUpperCase().slice(0, isVert ? 38 : 62);
    const hlX = isVert ? pad : pad + liveW + callW + 14;
    const hlY = isVert ? pad + barH + 6 : pad;
    const hlW = Math.max(180, width - hlX - pad);
    const hlH = isVert ? Math.round(barH * 0.85) : barH;

    ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
    ctx.beginPath();
    ctx.roundRect(hlX, hlY, hlW, hlH, 6);
    ctx.fill();
    // Crimson left accent stripe
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(hlX, hlY + 4, 5, hlH - 8);

    ctx.fillStyle = '#f8fafc';
    ctx.font = `800 ${Math.max(13, Math.round(hlH * 0.44))}px "Segoe UI", Arial, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText(hlText, hlX + 14, hlY + hlH / 2 + 1, hlW - 22);
    ctx.restore();
  }

  // ---- 0a. LitRPG Glowing Blue [SYSTEM] Notification Box ----
  if (systemBox && systemBox.body.trim() && !cta) {
    const ease = Math.min(1, systemBox.progress / 0.14);
    const pop = 0.88 + 0.12 * (1 - Math.pow(1 - ease, 3));
    const isVertical = height > width;
    const boxW = isVertical ? width * 0.86 : Math.min(width * 0.46, 560);
    const titleFont = Math.max(13, Math.round(Math.min(width, height) * 0.024));
    const bodyFont = Math.max(16, Math.round(Math.min(width, height) * 0.032));
    const padX = Math.round(boxW * 0.06);

    ctx.save();
    ctx.font = `700 ${bodyFont}px "Segoe UI", Arial, sans-serif`;
    const words = systemBox.body.trim().split(/\s+/);
    const lines: string[] = [];
    let cur = '';
    for (const w of words) {
      const test = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(test).width > boxW - padX * 2 && cur) {
        lines.push(cur);
        cur = w;
      } else {
        cur = test;
      }
    }
    if (cur) lines.push(cur);

    const lineH = Math.round(bodyFont * 1.32);
    const headerH = Math.round(titleFont * 2.1);
    const boxH = headerH + lines.length * lineH + Math.round(bodyFont * 1.1);
    const cx = width / 2;
    const cy = isVertical ? height * 0.17 : height * 0.19;

    ctx.globalAlpha = ease;
    ctx.translate(cx, cy);
    ctx.scale(pop, pop);

    ctx.shadowColor = 'rgba(56, 189, 248, 0.72)';
    ctx.shadowBlur = 26;
    const bgGrad = ctx.createLinearGradient(0, -boxH / 2, 0, boxH / 2);
    bgGrad.addColorStop(0, 'rgba(8, 28, 64, 0.92)');
    bgGrad.addColorStop(1, 'rgba(6, 16, 40, 0.94)');
    ctx.fillStyle = bgGrad;
    drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.lineWidth = 3;
    ctx.strokeStyle = '#38bdf8';
    drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
    ctx.stroke();

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.45)';
    drawRoundedRect(ctx, -boxW / 2 + 5, -boxH / 2 + 5, boxW - 10, boxH - 10, 10);
    ctx.stroke();

    ctx.fillStyle = 'rgba(56, 189, 248, 0.18)';
    drawRoundedRect(ctx, -boxW / 2 + 6, -boxH / 2 + 6, boxW - 12, headerH - 4, 8);
    ctx.fill();

    ctx.font = `800 ${titleFont}px "Segoe UI", Arial, sans-serif`;
    ctx.fillStyle = '#7dd3fc';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const headerTxt = `◆ ${(systemBox.title || 'SYSTEM NOTIFICATION').toUpperCase()} ◆`;
    ctx.fillText(headerTxt, 0, -boxH / 2 + headerH / 2 + 4);

    ctx.font = `800 ${bodyFont}px "Segoe UI", Arial, sans-serif`;
    ctx.fillStyle = '#f0f9ff';
    ctx.shadowColor = 'rgba(56, 189, 248, 0.6)';
    ctx.shadowBlur = 8;
    const startY = -boxH / 2 + headerH + Math.round(bodyFont * 0.85);
    lines.forEach((ln, idx) => {
      ctx.fillText(ln, 0, startY + idx * lineH);
    });

    ctx.restore();
  }

  // ---- 0. Product / Book Cover Showcase Card ----
  if (media && media.imageUrl && !cta) {
    const img = mediaImgCache.get(media.imageUrl);
    if (img && img.width > 0) {
      const ease = Math.min(1, media.progress / 0.14);
      const slide = 1 - Math.pow(1 - ease, 3);
      const isVertical = height > width;
      const boxW = isVertical ? width * 0.86 : Math.min(width * 0.44, 580);
      const aspect = img.height / img.width;
      const boxH = Math.min(boxW * aspect, height * (isVertical ? 0.34 : 0.44));
      const cx = isVertical ? width / 2 : width - boxW / 2 - width * 0.04;
      const cy = isVertical ? height * 0.22 : height * 0.28;

      ctx.save();
      ctx.globalAlpha = slide;
      ctx.translate(cx, cy - (1 - slide) * 24);

      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = 24;
      ctx.fillStyle = '#0b1020';
      drawRoundedRect(ctx, -boxW / 2 - 6, -boxH / 2 - 6, boxW + 12, boxH + 12, 18);
      ctx.fill();
      ctx.shadowBlur = 0;

      ctx.save();
      drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
      ctx.clip();
      ctx.drawImage(img, -boxW / 2, -boxH / 2, boxW, boxH);
      ctx.restore();

      ctx.lineWidth = 3;
      ctx.strokeStyle = '#38bdf8';
      drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
      ctx.stroke();

      if (media.label) {
        const lFont = Math.max(13, Math.round(Math.min(width, height) * 0.024));
        ctx.font = `800 ${lFont}px "Segoe UI", Arial, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const txt = media.label.toUpperCase();
        const lw = ctx.measureText(txt).width + lFont * 1.6;
        const lh = lFont * 1.85;
        ctx.fillStyle = '#fde047';
        drawRoundedRect(ctx, -lw / 2, -boxH / 2 - lh / 2, lw, lh, lh / 2);
        ctx.fill();
        ctx.fillStyle = '#0f172a';
        ctx.fillText(txt, 0, -boxH / 2 + 1);
      }

      ctx.restore();
    }
  }

  if (!enabled) {
    caption = null;
  }

  // ---- 1. Kinetic TikTok Captions ----
  if (caption && caption.text.trim()) {
    const words = caption.text.trim().split(/\s+/);
    const weights = words.map((w) => {
      const letters = w.replace(/[^a-zA-Z0-9]/g, '').length;
      const punctPause = /[.!?…]$/.test(w) ? 4.5 : /[,;:—–-]$/.test(w) ? 2.4 : 0;
      return Math.max(2, letters) + punctPause;
    });
    const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
    const targetWeight = Math.max(0, Math.min(1, caption.progress)) * totalWeight;
    let acc = 0;
    let activeIdx = words.length - 1;
    for (let i = 0; i < words.length; i++) {
      acc += weights[i];
      if (targetWeight <= acc) {
        activeIdx = i;
        break;
      }
    }
    const isVertical = height > width;
    const winSize = isVertical ? 4 : 6;
    const winStart = Math.floor(activeIdx / winSize) * winSize;
    const visible = words.slice(winStart, winStart + winSize);
    const localActive = activeIdx - winStart;

    const maxLineW = width * 0.84;
    let baseFont = Math.round(Math.min(width, height) * (isVertical ? 0.062 : 0.058));
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';

    ctx.font = `900 ${baseFont}px "Segoe UI", Impact, Arial, sans-serif`;
    const maxSingleW = Math.max(...visible.map((w) => ctx.measureText(w.toUpperCase()).width), 1);
    if (maxSingleW * 1.12 > maxLineW) {
      baseFont = Math.max(20, Math.floor(baseFont * (maxLineW / (maxSingleW * 1.12))));
      ctx.font = `900 ${baseFont}px "Segoe UI", Impact, Arial, sans-serif`;
    }

    const spaceW = ctx.measureText(' ').width * 1.12;
    const wordWidths = visible.map((w) => ctx.measureText(w.toUpperCase()).width);

    interface CapWord { text: string; width: number; isActive: boolean; }
    const lines: CapWord[][] = [];
    let curLine: CapWord[] = [];
    let curW = 0;
    for (let i = 0; i < visible.length; i++) {
      const item: CapWord = { text: visible[i].toUpperCase(), width: wordWidths[i], isActive: i === localActive };
      const addW = curLine.length === 0 ? item.width : spaceW + item.width;
      if (curLine.length > 0 && (curW + addW) * 1.06 > maxLineW) {
        lines.push(curLine);
        curLine = [item];
        curW = item.width;
      } else {
        curLine.push(item);
        curW += addW;
      }
    }
    if (curLine.length > 0) lines.push(curLine);

    const lineGap = Math.round(baseFont * 1.24);
    const blockH = lines.length * lineGap;
    const centerY = height * (isVertical ? 0.77 : 0.83);
    const firstLineY = centerY - (blockH - lineGap) / 2;

    if (caption.speaker) {
      const pillFont = Math.round(baseFont * 0.38);
      ctx.font = `800 ${pillFont}px "Segoe UI", Arial, sans-serif`;
      const label = caption.speaker.toUpperCase();
      const pw = Math.min(maxLineW, ctx.measureText(label).width + pillFont * 1.4);
      const ph = pillFont * 1.7;
      const pillY = firstLineY - baseFont * 1.05;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      drawRoundedRect(ctx, width / 2 - pw / 2, pillY - ph / 2, pw, ph, ph / 2);
      ctx.fill();
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(label, width / 2, pillY + 1, pw - pillFont * 0.8);
    }

    lines.forEach((line, li) => {
      const lineW = line.reduce((a, b) => a + b.width, 0) + spaceW * Math.max(0, line.length - 1);
      let cursorX = (width - lineW) / 2;
      const ly = firstLineY + li * lineGap;

      for (const item of line) {
        const cx = cursorX + item.width / 2;
        ctx.save();
        ctx.translate(cx, ly);
        const pop = item.isActive ? 1.12 : 1.0;
        ctx.scale(pop, pop);
        ctx.font = `900 ${baseFont}px "Segoe UI", Impact, Arial, sans-serif`;
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(6, baseFont * 0.18);
        ctx.strokeStyle = '#090b10';
        ctx.strokeText(item.text, 0, 0);
        ctx.fillStyle = item.isActive ? '#fde047' : '#ffffff';
        ctx.fillText(item.text, 0, 0);
        ctx.restore();

        cursorX += item.width + spaceW;
      }
    });
    ctx.restore();
  }

  // ---- 2. Branded CTA End Card ----
  if (cta) {
    const ease = Math.min(1, cta.progress / 0.18);
    const scale = 0.92 + 0.08 * (1 - Math.pow(1 - ease, 3));
    ctx.save();

    ctx.fillStyle = `rgba(10, 14, 24, ${0.78 * ease})`;
    ctx.fillRect(0, 0, width, height);

    ctx.translate(width / 2, height / 2);
    ctx.scale(scale, scale);

    const cardW = Math.min(width * 0.86, 760);
    const cardH = Math.min(height * 0.42, 420);
    const minDim = Math.min(width, height);

    const grad = ctx.createLinearGradient(-cardW / 2, -cardH / 2, cardW / 2, cardH / 2);
    grad.addColorStop(0, '#172033');
    grad.addColorStop(1, '#0f172a');
    ctx.fillStyle = grad;
    drawRoundedRect(ctx, -cardW / 2, -cardH / 2, cardW, cardH, 28);
    ctx.fill();

    ctx.lineWidth = 4;
    ctx.strokeStyle = '#38bdf8';
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const badgeText = (cta.badge ?? 'FREE · LINK IN BIO').toUpperCase();
    const badgeFont = Math.round(minDim * 0.032);
    ctx.font = `800 ${badgeFont}px "Segoe UI", Arial, sans-serif`;
    const bw = ctx.measureText(badgeText).width + badgeFont * 2;
    const bh = badgeFont * 1.9;
    ctx.fillStyle = '#fde047';
    drawRoundedRect(ctx, -bw / 2, -cardH * 0.34 - bh / 2, bw, bh, bh / 2);
    ctx.fill();
    ctx.fillStyle = '#0f172a';
    ctx.fillText(badgeText, 0, -cardH * 0.34 + 1);

    const maxCardTextW = cardW * 0.86;
    const titleFont = Math.round(minDim * 0.078);
    ctx.font = `900 ${titleFont}px "Segoe UI", Arial, sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(cta.title, 0, -cardH * 0.04, maxCardTextW);

    if (cta.subtitle) {
      const subFont = Math.round(minDim * 0.036);
      ctx.font = `600 ${subFont}px "Segoe UI", Arial, sans-serif`;
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText(cta.subtitle, 0, cardH * 0.17, maxCardTextW);
    }

    if (cta.url) {
      const urlFont = Math.round(minDim * 0.034);
      ctx.font = `700 ${urlFont}px "Segoe UI", monospace`;
      const uw = Math.min(cardW * 0.88, ctx.measureText(cta.url).width + urlFont * 1.8);
      const uh = urlFont * 1.9;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
      drawRoundedRect(ctx, -uw / 2, cardH * 0.35 - uh / 2, uw, uh, 14);
      ctx.fill();
      ctx.fillStyle = '#38bdf8';
      ctx.fillText(cta.url, 0, cardH * 0.35 + 1, uw - urlFont * 0.9);
    }

    ctx.restore();
  }
}
