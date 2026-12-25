"use client";

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type WheelEvent as ReactWheelEvent } from "react";
import { createPortal } from "react-dom";
import { Maximize2, X, ZoomIn, ZoomOut } from "lucide-react";
import { useOptionalI18n } from "../i18n/I18nProvider";

const MIN_SCALE = 1;
const MAX_SCALE = 8;
const DOUBLE_CLICK_SCALE = 2.5;
const clampScale = (value: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));

// 全屏灯箱：滚轮/双击缩放、拖拽平移，Esc 或点击空白处关闭。
// 通过 createPortal 挂载到 body，z-index 低于 PWA toast（z-[100]）。
export function ImageLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const i18n = useOptionalI18n();
  const isZh = (i18n?.locale ?? "zh-cn") === "zh-cn";
  const labels = {
    close: isZh ? "关闭" : "Close",
    zoomIn: isZh ? "放大" : "Zoom in",
    zoomOut: isZh ? "缩小" : "Zoom out",
    reset: isZh ? "重置缩放" : "Reset zoom",
    hint: isZh
      ? "滚轮或双击缩放 · 拖动移动 · 点击空白处或按 Esc 关闭"
      : "Scroll or double-click to zoom · drag to pan · click the backdrop or press Esc to close",
  };

  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; baseX: number; baseY: number } | null>(null);
  const dragMovedRef = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  const reset = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const zoomBy = useCallback((delta: number) => setScale((value) => clampScale(value + delta)), []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.documentElement.style.overflow = previousOverflow;
    };
  }, [onClose]);

  const onWheel = (event: ReactWheelEvent) => {
    zoomBy(event.deltaY < 0 ? 0.25 : -0.25);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, baseX: offset.x, baseY: offset.y };
    dragMovedRef.current = false;
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLImageElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || scale <= 1) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 4) dragMovedRef.current = true;
    setOffset({ x: drag.baseX + dx, y: drag.baseY + dy });
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };

  const onDoubleClick = () => {
    if (scale > 1) reset();
    else setScale(DOUBLE_CLICK_SCALE);
  };

  const iconButtonClass =
    "inline-flex h-10 w-10 items-center justify-center rounded-full bg-white/90 text-slate-900 shadow-lg transition hover:bg-white";

  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/85 backdrop-blur-sm"
      onClick={(event) => {
        if (event.target === event.currentTarget && !dragMovedRef.current) onClose();
      }}
      onWheel={onWheel}
    >
      {/* 灯箱展示的多为本地 blob: URL 或已渲染预览，next/image 优化不适用 */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={alt}
        draggable={false}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={onDoubleClick}
        className="max-h-[88vh] max-w-[92vw] select-none object-contain shadow-2xl"
        style={{
          transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          cursor: scale > 1 ? "grab" : "zoom-in",
        }}
      />

      <div className="absolute right-4 top-4 flex items-center gap-2">
        <button type="button" onClick={() => zoomBy(-0.25)} aria-label={labels.zoomOut} title={labels.zoomOut} className={iconButtonClass}>
          <ZoomOut className="h-5 w-5" />
        </button>
        <button type="button" onClick={() => zoomBy(0.25)} aria-label={labels.zoomIn} title={labels.zoomIn} className={iconButtonClass}>
          <ZoomIn className="h-5 w-5" />
        </button>
        <button type="button" onClick={reset} aria-label={labels.reset} title={labels.reset} className={iconButtonClass}>
          <Maximize2 className="h-5 w-5" />
        </button>
        <button
          type="button"
          ref={closeRef}
          onClick={onClose}
          aria-label={labels.close}
          title={labels.close}
          className={`${iconButtonClass} ring-2 ring-white/40`}
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-5 flex justify-center px-4">
        <div className="rounded-full bg-black/45 px-4 py-1.5 text-center text-xs text-white/80">{labels.hint}</div>
      </div>
    </div>,
    document.body,
  );
}

// 可复用的可点击放大预览图：src 为空时不渲染；children 可自定义触发内容（默认渲染 <img>）。
// 用法：外层给定尺寸容器（如 aspect-square 盒子），本组件默认填满并 object-contain。
export default function ZoomableImage({
  src,
  alt,
  className,
  imgClassName,
  children,
}: {
  src: string | null | undefined;
  alt: string;
  className?: string;
  imgClassName?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const i18n = useOptionalI18n();
  const isZh = (i18n?.locale ?? "zh-cn") === "zh-cn";

  if (!src) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={isZh ? `放大预览：${alt}` : `Enlarge preview: ${alt}`}
        title={isZh ? "点击放大预览" : "Click to enlarge"}
        className={`block cursor-zoom-in focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${className ?? ""}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {children ?? <img src={src} alt={alt} draggable={false} className={imgClassName ?? "h-full w-full object-contain"} />}
      </button>
      {open && <ImageLightbox src={src} alt={alt} onClose={() => setOpen(false)} />}
    </>
  );
}
