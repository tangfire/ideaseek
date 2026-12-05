import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';

/**
 * 文件 → 可编辑文本（论文分析步骤的"上传文件而不是粘贴"入口）。
 *
 * - PDF 走 pdfjs-dist：**动态 import**，只在用户真的选了 PDF 时才加载，
 *   首包不背这个依赖；worker 用 `?url` 资源地址（构建期发射，随 dist 部署）。
 * - 文本类（TXT/MD/CSV/JSON）直接按 UTF-8 读。
 * - 提取是尽力而为：扫描件（无文字层）与缺 ToUnicode 的字体可能得到空文，
 *   这两种情况**抛错**让用户改走粘贴，绝不把空串当成功塞进文本框。
 * - 超过材料 200KB 上限按比例截断并如实标注（服务端还有同一道硬闸）。
 */

const MAX_MATERIAL_BYTES = 200 * 1024;
const TEXT_NAME = /\.(txt|md|csv|json|text)$/i;

export interface ExtractResult {
  text: string;
  truncated: boolean;
}

export function isSupportedFile(file: File): boolean {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) return true;
  if (TEXT_NAME.test(file.name)) return true;
  return file.type.startsWith('text/');
}

function clampToLimit(text: string): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= MAX_MATERIAL_BYTES) return { text, truncated: false };
  // 按比例缩再微调，避免 CJK 三字节把估算放大后仍超限。
  let candidate = text.slice(0, Math.floor(text.length * (MAX_MATERIAL_BYTES / encoder.encode(text).length)));
  while (encoder.encode(candidate).length > MAX_MATERIAL_BYTES) {
    candidate = candidate.slice(0, Math.floor(candidate.length * 0.9));
  }
  return { text: candidate, truncated: true };
}

async function extractPdfText(file: File): Promise<string> {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const loadingTask = pdfjs.getDocument({ data: await file.arrayBuffer() });
  let doc: Awaited<typeof loadingTask.promise>;
  try {
    doc = await loadingTask.promise;
  } catch (err) {
    await loadingTask.destroy().catch(() => undefined);
    const name = (err as { name?: string }).name ?? '';
    if (name === 'PasswordException') throw new Error('这个 PDF 已加密，需要密码才能读取，请改用文本粘贴。');
    throw new Error('无法解析这个 PDF（可能已损坏），可改用文本粘贴。');
  }
  try {
    const pages: string[] = [];
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      let pageText = '';
      for (const item of content.items) {
        if ('str' in item) {
          pageText += item.str;
          if (item.hasEOL) pageText += '\n';
        }
      }
      pages.push(pageText);
      page.cleanup();
    }
    const text = pages.join('\n\n');
    if (!text.trim()) {
      throw new Error('PDF 里没有可提取的文字（可能是扫描件），请直接粘贴文本。');
    }
    return text;
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

export async function extractFileText(file: File): Promise<ExtractResult> {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  const raw = isPdf ? await extractPdfText(file) : await file.text();
  const clamped = clampToLimit(raw);
  return { text: clamped.text, truncated: clamped.truncated };
}
