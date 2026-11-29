import { describe, expect, it } from 'vitest';
import { extractFileText, isSupportedFile } from '../src/extract-text';

describe('文件提取助手', () => {
  it('文本类文件按 UTF-8 直读', async () => {
    const file = new File(['论文正文 fixture content'], 'paper.txt', { type: 'text/plain' });
    const result = await extractFileText(file);
    expect(result.text).toContain('fixture content');
    expect(result.truncated).toBe(false);
  });

  it('isSupportedFile 白名单：PDF/文本类过，图片与压缩包拒', () => {
    expect(isSupportedFile(new File([''], 'a.pdf', { type: 'application/pdf' }))).toBe(true);
    expect(isSupportedFile(new File([''], 'a.txt', { type: 'text/plain' }))).toBe(true);
    expect(isSupportedFile(new File([''], 'a.md', { type: '' }))).toBe(true);
    expect(isSupportedFile(new File([''], 'a.json', { type: 'application/json' }))).toBe(true);
    expect(isSupportedFile(new File([''], 'a.png', { type: 'image/png' }))).toBe(false);
    expect(isSupportedFile(new File([''], 'a.zip', { type: 'application/zip' }))).toBe(false);
  });

  it('超过 200KB 截断并如实标注（服务端还有同一道硬闸）', async () => {
    const big = new File(['x'.repeat(300 * 1024)], 'big.txt', { type: 'text/plain' });
    const result = await extractFileText(big);
    expect(result.truncated).toBe(true);
    expect(new TextEncoder().encode(result.text).length).toBeLessThanOrEqual(200 * 1024);
  });
});
