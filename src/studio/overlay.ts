/**
 * 2D Overlay renderer for:
 *  1. Viral Kinetic TikTok Captions (word-by-word pop + yellow active highlight + bold dark outline)
 *  2. Branded CTA End Card (animated dark glass card + badge + title + subtitle + URL)
 *
 * Used BOTH for the live viewport overlay AND composited onto every exported
 * MP4 frame so captions & CTA cards are burned straight into the final video!
 */

export interface CaptionState {
  text: string;
  speaker?: string;
  /** 0..1 progress through the spoken line. */
  progress: number;
}

export interface CtaState {
  title: string;
  subtitle?: string;
  url?: string;
  badge?: string;
  /** 0..1 progress through the CTA beat. */
  progress: number;
}

export interface MediaOverlayState {
  imageUrl: string;
  label?: string;
  /** 0..1 progress through the beat. */
  progress: number;
}

export interface SystemBoxState {
  title?: string;
  body: string;
  /** 0..1 progress through the beat. */
  progress: number;
}

const mediaImgCache = new Map<string, HTMLImageElement>();

function getMediaImage(url: string): HTMLImageElement | null {
  let img = mediaImgCache.get(url);
  if (!img) {
    img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = url;
    mediaImgCache.set(url, img);
  }
  return img.complete && img.naturalWidth > 0 ? img : null;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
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

/**
 * Draw kinetic captions and/or CTA end card onto any 2D canvas context
 * (live overlay canvas OR offscreen MP4 export compositor canvas).
 */
export function drawStudioOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  caption: CaptionState | null,
  cta: CtaState | null,
  enabled = true,
  media: MediaOverlayState | null = null,
  systemBox: SystemBoxState | null = null
): void {
  if (!enabled && !cta && !media && !systemBox) return;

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
    ctx.font = `700 ${bodyFont}px "Segoe UI", system-ui, sans-serif`;
    // Simple word wrap for system box body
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

    // Holographic dark-blue glass background + cyan neon outer glow
    ctx.shadowColor = 'rgba(56, 189, 248, 0.72)';
    ctx.shadowBlur = 26;
    const bgGrad = ctx.createLinearGradient(0, -boxH / 2, 0, boxH / 2);
    bgGrad.addColorStop(0, 'rgba(8, 28, 64, 0.92)');
    bgGrad.addColorStop(1, 'rgba(6, 16, 40, 0.94)');
    ctx.fillStyle = bgGrad;
    drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
    ctx.fill();
    ctx.shadowBlur = 0;

    // Double sci-fi/LitRPG border
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#38bdf8';
    drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
    ctx.stroke();

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.45)';
    drawRoundedRect(ctx, -boxW / 2 + 5, -boxH / 2 + 5, boxW - 10, boxH - 10, 10);
    ctx.stroke();

    // Header bar
    ctx.fillStyle = 'rgba(56, 189, 248, 0.18)';
    drawRoundedRect(ctx, -boxW / 2 + 6, -boxH / 2 + 6, boxW - 12, headerH - 4, 8);
    ctx.fill();

    ctx.font = `800 ${titleFont}px "Segoe UI", system-ui, sans-serif`;
    ctx.fillStyle = '#7dd3fc';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const headerTxt = `◆ ${(systemBox.title || 'SYSTEM NOTIFICATION').toUpperCase()} ◆`;
    ctx.fillText(headerTxt, 0, -boxH / 2 + headerH / 2 + 4);

    // Body lines
    ctx.font = `800 ${bodyFont}px "Segoe UI", system-ui, sans-serif`;
    ctx.fillStyle = '#f0f9ff';
    ctx.shadowColor = 'rgba(56, 189, 248, 0.6)';
    ctx.shadowBlur = 8;
    const startY = -boxH / 2 + headerH + Math.round(bodyFont * 0.85);
    lines.forEach((ln, idx) => {
      ctx.fillText(ln, 0, startY + idx * lineH);
    });

    ctx.restore();
  }

  // ---- 0. Product Screenshot Showcase Card (Picture-in-Picture / Top Card) ----
  if (media && media.imageUrl && !cta) {
    const img = getMediaImage(media.imageUrl);
    if (img) {
      const ease = Math.min(1, media.progress / 0.14);
      const slide = (1 - Math.pow(1 - ease, 3));
      const isVertical = height > width;
      const boxW = isVertical ? width * 0.86 : Math.min(width * 0.44, 580);
      const aspect = img.naturalHeight / img.naturalWidth;
      const boxH = Math.min(boxW * aspect, height * (isVertical ? 0.34 : 0.44));
      const cx = isVertical ? width / 2 : width - boxW / 2 - width * 0.04;
      const cy = isVertical ? height * 0.22 : height * 0.28;

      ctx.save();
      ctx.globalAlpha = slide;
      ctx.translate(cx, cy - (1 - slide) * 24);

      // Soft drop shadow + glowing cyan frame
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = 24;
      ctx.fillStyle = '#0b1020';
      drawRoundedRect(ctx, -boxW / 2 - 6, -boxH / 2 - 6, boxW + 12, boxH + 12, 18);
      ctx.fill();
      ctx.shadowBlur = 0;

      // Clip image to rounded rectangle
      ctx.save();
      drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
      ctx.clip();
      ctx.drawImage(img, -boxW / 2, -boxH / 2, boxW, boxH);
      ctx.restore();

      // Accent border
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#38bdf8';
      drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
      ctx.stroke();

      // Optional label pill at top-left of card
      if (media.label) {
        const lFont = Math.max(13, Math.round(Math.min(width, height) * 0.024));
        ctx.font = `800 ${lFont}px "Segoe UI", system-ui, sans-serif`;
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
    // Still allow CTA even if captions are toggled off
    caption = null;
  }

  // ---- 1. Kinetic TikTok Captions (weighted word timing + auto-wrapped + auto-scaled!) ----
  if (caption && caption.text.trim()) {
    const words = caption.text.trim().split(/\s+/);
    // Weight each word by spoken length + punctuation pauses so the yellow highlight stays locked to TTS!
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
    // Show a punchy rolling window (CapCut / Hormozi style)
    const winSize = isVertical ? 4 : 6;
    const winStart = Math.floor(activeIdx / winSize) * winSize;
    const visible = words.slice(winStart, winStart + winSize);
    const localActive = activeIdx - winStart;

    const maxLineW = width * 0.84;
    let baseFont = Math.round(Math.min(width, height) * (isVertical ? 0.062 : 0.058));
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';

    // Ensure even the widest single word fits cleanly inside maxLineW (with 1.12x active pop headroom)
    ctx.font = `900 ${baseFont}px "Segoe UI", Impact, system-ui, sans-serif`;
    const maxSingleW = Math.max(...visible.map((w) => ctx.measureText(w.toUpperCase()).width), 1);
    if (maxSingleW * 1.12 > maxLineW) {
      baseFont = Math.max(20, Math.floor(baseFont * (maxLineW / (maxSingleW * 1.12))));
      ctx.font = `900 ${baseFont}px "Segoe UI", Impact, system-ui, sans-serif`;
    }

    const spaceW = ctx.measureText(' ').width * 1.12;
    const wordWidths = visible.map((w) => ctx.measureText(w.toUpperCase()).width);

    // Wrap visible words into 1 or 2 balanced lines that strictly stay within maxLineW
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

    // Optional speaker pill just above the top caption line
    if (caption.speaker) {
      const pillFont = Math.round(baseFont * 0.38);
      ctx.font = `800 ${pillFont}px "Segoe UI", system-ui, sans-serif`;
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

    // Draw each wrapped line centered; the currently spoken word pops in bright yellow!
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
        ctx.font = `900 ${baseFont}px "Segoe UI", Impact, system-ui, sans-serif`;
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

    // Dark translucent vignette over stage
    ctx.fillStyle = `rgba(10, 14, 24, ${0.78 * ease})`;
    ctx.fillRect(0, 0, width, height);

    ctx.translate(width / 2, height / 2);
    ctx.scale(scale, scale);

    const cardW = Math.min(width * 0.86, 760);
    const cardH = Math.min(height * 0.42, 420);
    const minDim = Math.min(width, height);

    // Card background
    const grad = ctx.createLinearGradient(-cardW / 2, -cardH / 2, cardW / 2, cardH / 2);
    grad.addColorStop(0, '#172033');
    grad.addColorStop(1, '#0f172a');
    ctx.fillStyle = grad;
    drawRoundedRect(ctx, -cardW / 2, -cardH / 2, cardW, cardH, 28);
    ctx.fill();

    // Accent border
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#38bdf8';
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Top badge
    const badgeText = (cta.badge ?? 'FREE · LINK IN BIO').toUpperCase();
    const badgeFont = Math.round(minDim * 0.032);
    ctx.font = `800 ${badgeFont}px "Segoe UI", system-ui, sans-serif`;
    const bw = ctx.measureText(badgeText).width + badgeFont * 2;
    const bh = badgeFont * 1.9;
    ctx.fillStyle = '#fde047';
    drawRoundedRect(ctx, -bw / 2, -cardH * 0.34 - bh / 2, bw, bh, bh / 2);
    ctx.fill();
    ctx.fillStyle = '#0f172a';
    ctx.fillText(badgeText, 0, -cardH * 0.34 + 1);

    // Main title (clamped to card width so long book titles never overflow)
    const maxCardTextW = cardW * 0.86;
    const titleFont = Math.round(minDim * 0.078);
    ctx.font = `900 ${titleFont}px "Segoe UI", system-ui, sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(cta.title, 0, -cardH * 0.04, maxCardTextW);

    // Subtitle
    if (cta.subtitle) {
      const subFont = Math.round(minDim * 0.036);
      ctx.font = `600 ${subFont}px "Segoe UI", system-ui, sans-serif`;
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText(cta.subtitle, 0, cardH * 0.17, maxCardTextW);
    }

    // URL pill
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
