import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  selectionBoxFromPoints,
  type BackgroundSelectionPrompt,
  type SelectionPoint,
} from "../lib/promptedBackgroundRemoval";

type BackgroundSelectionDialogProps = {
  file: File;
  onCancel: () => void;
  onApply: (prompt: BackgroundSelectionPrompt) => void;
};

const MIN_POINT_DISTANCE = 0.004;

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function distance(first: SelectionPoint, second: SelectionPoint): number {
  return Math.hypot(first.x - second.x, first.y - second.y);
}

export function BackgroundSelectionDialog({
  file,
  onCancel,
  onApply,
}: BackgroundSelectionDialogProps) {
  const imageRef = useRef<HTMLImageElement>(null);
  const isDrawingRef = useRef(false);
  const [boundaryPoints, setBoundaryPoints] = useState<SelectionPoint[]>([]);
  const [isDrawing, setIsDrawing] = useState(false);
  const [previewUrl, setPreviewUrl] = useState("");
  const selectionBox = selectionBoxFromPoints(boundaryPoints);
  const hasUsableSelection = Boolean(
    boundaryPoints.length >= 3
      && selectionBox
      && selectionBox.x2 - selectionBox.x1 >= 0.03
      && selectionBox.y2 - selectionBox.y1 >= 0.03,
  );

  useEffect(() => {
    const nextPreviewUrl = URL.createObjectURL(file);
    setPreviewUrl(nextPreviewUrl);
    return () => URL.revokeObjectURL(nextPreviewUrl);
  }, [file]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onCancel]);

  function pointFromClient(clientX: number, clientY: number): SelectionPoint | null {
    const image = imageRef.current;
    if (!image) return null;
    const rect = image.getBoundingClientRect();
    return {
      x: clamp((clientX - rect.left) / rect.width),
      y: clamp((clientY - rect.top) / rect.height),
    };
  }

  function pointFromEvent(event: ReactPointerEvent<HTMLDivElement>): SelectionPoint | null {
    return pointFromClient(event.clientX, event.clientY);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    const point = pointFromEvent(event);
    if (!point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setBoundaryPoints([point]);
    isDrawingRef.current = true;
    setIsDrawing(true);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!isDrawingRef.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const coalescedEvents = event.nativeEvent.getCoalescedEvents?.() ?? [];
    const nextPoints = [...coalescedEvents, event.nativeEvent]
      .map((nativeEvent) => pointFromClient(nativeEvent.clientX, nativeEvent.clientY))
      .filter((point): point is SelectionPoint => point !== null);
    if (nextPoints.length === 0) return;
    setBoundaryPoints((current) => {
      const updated = [...current];
      for (const point of nextPoints) {
        const lastPoint = updated[updated.length - 1];
        if (!lastPoint || distance(lastPoint, point) >= MIN_POINT_DISTANCE) updated.push(point);
      }
      return updated;
    });
  }

  function finishDrawing(event: ReactPointerEvent<HTMLDivElement>) {
    if (!isDrawingRef.current) return;
    const point = pointFromEvent(event);
    if (point) {
      setBoundaryPoints((current) => {
        const lastPoint = current[current.length - 1];
        return lastPoint && distance(lastPoint, point) >= MIN_POINT_DISTANCE
          ? [...current, point]
          : current;
      });
    }
    isDrawingRef.current = false;
    setIsDrawing(false);
  }

  const polygonPoints = boundaryPoints
    .map((point) => `${point.x * 1000},${point.y * 1000}`)
    .join(" ");
  const outsidePath = boundaryPoints.length > 1
    ? `M 0 0 H 1000 V 1000 H 0 Z M ${polygonPoints} Z`
    : "";

  return (
    <div className="selection-dialog-backdrop" role="presentation">
      <section
        className="selection-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="selection-dialog-title"
      >
        <div className="selection-dialog-heading">
          <div>
            <h2 id="selection-dialog-title">商品をなぞって囲む</h2>
            <p>正確な輪郭でなくて大丈夫です。商品がすべて入るよう、大まかに一周してください。</p>
          </div>
          <button type="button" className="btn selection-dialog-close" onClick={onCancel}>
            閉じる
          </button>
        </div>

        <div className="selection-image-frame">
          <div
            className={`selection-canvas${isDrawing ? " is-drawing" : ""}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrawing}
            onPointerCancel={finishDrawing}
            onLostPointerCapture={() => {
              isDrawingRef.current = false;
              setIsDrawing(false);
            }}
          >
            {previewUrl && (
              <img ref={imageRef} src={previewUrl} alt="背景を白くする写真" draggable={false} />
            )}
            {boundaryPoints.length > 1 && (
              <svg
                className="selection-lasso-overlay"
                viewBox="0 0 1000 1000"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {hasUsableSelection && (
                  <path
                    d={outsidePath}
                    fill="rgba(0, 0, 0, 0.45)"
                    fillRule="evenodd"
                  />
                )}
                <polygon
                  points={polygonPoints}
                  fill={hasUsableSelection ? "rgba(239, 49, 35, 0.10)" : "none"}
                  stroke="#ef3123"
                  strokeWidth="4"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
            )}
          </div>
        </div>

        <p className="selection-dialog-help">
          {hasUsableSelection
            ? "線の外側を白くし、内側は線のすぐ近くだけ背景色を確認します。"
            : "商品を切らないよう、輪郭より少し外側をゆっくり一周してください。"}
        </p>
        <div className="selection-dialog-actions">
          <button
            type="button"
            className="btn"
            onClick={() => setBoundaryPoints([])}
            disabled={boundaryPoints.length === 0}
          >
            なぞり直す
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!hasUsableSelection || !selectionBox}
            onClick={() => selectionBox && onApply({ box: selectionBox, boundaryPoints })}
          >
            この囲みで白抜き
          </button>
        </div>
      </section>
    </div>
  );
}
