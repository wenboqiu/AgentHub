import { useEffect, useState } from "react";
import type { Api } from "./lib/api";

/** 同一张图只拉一次（消息列表重渲染、翻回来都不重新下载） */
const cache = new Map<string, Promise<string>>();

function load(api: Api, path: string): Promise<string> {
  let p = cache.get(path);
  if (!p) {
    p = api.messageImage(path);
    // 失败不缓存，下次渲染再试
    p.catch(() => { if (cache.get(path) === p) cache.delete(path); });
    cache.set(path, p);
  }
  return p;
}

type Props = {
  /** data URL 直接渲染；服务端按需图片路径（/sessions/.../images/k）先拉回来再渲染 */
  src: string;
  api: Api;
  onPreview(url: string): void;
};

/** 会话消息里的一张图：大图不再随消息列表整体下发，这里按需加载 */
export default function SessionImage({ src, api, onPreview }: Props) {
  const inline = src.startsWith("data:");
  const [url, setUrl] = useState<string | null>(inline ? src : null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setUrl(src.startsWith("data:") ? src : null);
    setFailed(false);
    if (src.startsWith("data:")) return;
    let cancelled = false;
    load(api, src)
      .then((u) => { if (!cancelled) setUrl(u); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [src, api]);

  if (failed) return <span className="msg-image missing">[图片加载失败]</span>;
  if (!url) return <div className="msg-image" style={{ width: 160, height: 100, background: "var(--line, rgba(128,128,128,.2))", borderRadius: 12 }} aria-hidden="true" />;
  return <img className="msg-image" src={url} alt="消息图片" loading="lazy" onClick={() => onPreview(url)} />;
}
