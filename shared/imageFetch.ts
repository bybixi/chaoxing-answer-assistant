/**
 * 图片抓取：只能在 Service Worker 里做（设计文档 §5.2）。
 * 内容脚本 fetch 跨域图片会被页面 CORS 拦截；
 * SW 持有 host_permissions，fetch 不受 CORS 限制。
 */

/** 单张图片的大小上限：超过就放弃（大图 base64 后会让请求体膨胀到超时/被拒） */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** 单张图片抓取超时，避免卡死的图床永久阻塞题目求解 */
const IMAGE_TIMEOUT_MS = 15_000;

/** 从文件头魔数猜图片类型（服务器给 octet-stream 时兜底；非图片一律返回 null） */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
    return 'image/gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export async function fetchImageAsDataUrl(url: string, report: (why:string)=>void = ()=>{}): Promise<string | null> {
  try {
    if (url.startsWith('data:image/')) return url;
    if (!/^https?:/i.test(url)) { report('图片地址不可访问'); return null; }
    const res = await fetch(url, {
      headers: { Accept: 'image/webp,image/png,image/jpeg,image/*;q=0.8' },
      credentials: 'include',
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    if (!res.ok) { report('HTTP ' + res.status); return null; }
    const blob = await res.blob();
    if (blob.size === 0 || blob.size > MAX_IMAGE_BYTES) { report(blob.size ? '超过 4 MB' : '响应为空'); return null; }
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);

    const sniffed = sniffImageType(bytes);
    const mime = sniffed;
    if (!mime) { report(blob.type.includes('html') ? '返回登录页或错误页' : '图片格式无法识别'); return null; }

    // btoa 只接受 latin1 字符串，分块拼接避免栈溢出
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return `data:${mime};base64,${btoa(bin)}`;
  } catch (err) {
    report((err as Error).name === "TimeoutError" ? "下载超时" : "网络或域名权限受限");
    return null;
  }
}

export async function fetchImagesAsDataUrls(
  urls: string[],
  report: (why:string)=>void = ()=>{},
): Promise<{ url: string; dataUrl: string }[]> {
  const results = await Promise.all(
    [...new Set(urls)].map(async (url) => ({ url, dataUrl: await fetchImageAsDataUrl(url,why=>report((URL.canParse(url) ? new URL(url).hostname : '') + ' ' + why)) })),
  );
  return results.filter((r): r is { url: string; dataUrl: string } => r.dataUrl !== null);
}
