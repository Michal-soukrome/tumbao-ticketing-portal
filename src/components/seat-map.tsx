import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import Panzoom, { type PanzoomObject } from "@panzoom/panzoom";
import { Minus, Plus, RotateCcw } from "lucide-react";
import type { SeatDto } from "../domain/models";
import { Button } from "./ui";

// Phones: the 900x400 plan would render seats about 4 px wide. In compact mode the plan is drawn at 2.4x its natural size
// (seats about 24 px, a comfortable tap target) inside a tall viewport that is panned and pinch-zoomed.
const COMPACT_QUERY = "(max-width: 767px)";
const COMPACT_SCALE = 2.4;
const PLAN_WIDTH = 900 * COMPACT_SCALE;
const PLAN_HEIGHT = 400 * COMPACT_SCALE;

function useCompactLayout() {
  const read = () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(COMPACT_QUERY).matches : false);
  const [compact, setCompact] = useState(read);
  useEffect(() => {
    if (!window.matchMedia) return;
    const query = window.matchMedia(COMPACT_QUERY);
    const update = () => setCompact(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return compact;
}

interface SeatMapProps {
  seats: SeatDto[];
  selected: Set<string>;
  ownedHeld?: Set<string>;
  selectionLocked?: boolean;
  onToggle: (seat: SeatDto) => void;
}

const statusLabel = (seat: SeatDto, selected: boolean, ownedHeld: boolean) =>
  `Section ${seat.section}, row ${seat.rowLabel}, seat ${seat.seatNumber}, ${seat.status === "RESERVED" ? "reserved" : `${seat.priceCategory}, ${seat.priceMinor / 100} CZK, ${selected ? "selected" : ownedHeld ? "held by you" : seat.status.toLowerCase()}`}`;

const CATEGORY_FILL: Record<string, string> = {
  ORANGE: "#f59a23",
  GREEN: "#66b96c",
  BLUE: "#83abe2",
  BROWN: "#a87555",
  "1st category": "#f59a23",
  "2nd category": "#83abe2",
  "3rd category": "#f2ce2f",
};

function seatStyle(seat: SeatDto, isSelected: boolean, isOwnedHeld: boolean) {
  if (isSelected) return { fill: "#e55f43", stroke: "#551b11", strokeWidth: 2 };
  if (isOwnedHeld)
    return {
      fill: "#e4bb39",
      stroke: "#3d3108",
      strokeWidth: 2.2,
      className: "drop-shadow-[0_0_2px_rgba(255,210,45,0.85)]",
    };
  if (seat.status === "RESERVED")
    return { fill: "#64748b", stroke: "#475569", cursor: "not-allowed" };
  if (seat.status === "SOLD")
    return { fill: "#bcc4ce", stroke: "#757b87", cursor: "not-allowed" };
  if (seat.status === "HELD") return { fill: "#d3a93c", stroke: "#6f5210" };
  const fill = CATEGORY_FILL[seat.priceCategory];
  if (!fill) throw new Error(`Unknown seat category: ${seat.priceCategory}`);
  return { fill, stroke: "#344252" };
}

function VenueFixtures() {
  const sectionLabels = [
    ["D", 226, 39],
    ["C", 370, 39],
    ["B", 502, 39],
    ["A", 658, 39],
    ["H", 226, 156],
    ["G", 370, 156],
    ["F", 502, 156],
    ["E", 658, 156],
    ["L", 232, 273],
    ["K", 370, 273],
    ["J", 502, 273],
    ["I", 652, 273],
  ] as const;

  const sectionLabelProps = {
    fill: "#263649",
    textAnchor: "middle" as const,
    fontWeight: 850,
    letterSpacing: "0.08em",
    fontSize: 6,
  };

  return (
    <g data-testid="interactive-venue-plan" aria-hidden="true">
      <rect
        x="1"
        y="1"
        width="898"
        height="398"
        rx="12"
        fill="#f7fafb"
        stroke="#d2dce3"
        strokeWidth={1.5}
      />
      <rect
        x="311"
        y="5"
        width="274"
        height="22"
        rx="1"
        fill="#cbdced"
        stroke="#43566c"
        strokeWidth={1}
      />
      <text {...sectionLabelProps} fontSize={7} x="448" y="19">
        PODIUM
      </text>
      {sectionLabels.map(([label, x, y]) => (
        <text key={label} {...sectionLabelProps} x={x} y={y}>
          SEKTOR {label}
        </text>
      ))}
      <text {...sectionLabelProps} x="100" y="115">SEKTOR M vlevo</text>
      <text {...sectionLabelProps} x="778" y="115">SEKTOR M vpravo</text>
      <text {...sectionLabelProps} x="450" y="374">
        VCHOD
      </text>
    </g>
  );
}

export function SeatMap({
  seats,
  selected,
  ownedHeld = new Set(),
  selectionLocked = false,
  onToggle,
}: SeatMapProps) {
  const panRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const compact = useCompactLayout();
  const panzoomRef = useRef<PanzoomObject | null>(null);
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    const element = panRef.current;
    const viewport = viewportRef.current;
    if (!element || !viewport) return;
    const { width: viewWidth, height: viewHeight } = viewport.getBoundingClientRect();
    const instance = Panzoom(
      element,
      compact
        ? {
            // Start centred on the middle sections at a tappable size; zoom out to see the whole plan.
            minScale: Math.min(viewWidth / PLAN_WIDTH, viewHeight / PLAN_HEIGHT),
            maxScale: 1.6,
            startScale: 1,
            startX: (viewWidth - PLAN_WIDTH) / 2,
            startY: (viewHeight - PLAN_HEIGHT) / 2,
            cursor: "grab",
          }
        : { minScale: 0.8, maxScale: 3.5, contain: "outside", cursor: "grab" },
    );
    panzoomRef.current = instance;
    const wheel = (event: WheelEvent) => instance.zoomWithWheel(event);
    viewport.addEventListener("wheel", wheel, { passive: false });
    const changed = () => setZoom(instance.getScale());
    element.addEventListener("panzoomchange", changed);
    return () => {
      viewport.removeEventListener("wheel", wheel);
      element.removeEventListener("panzoomchange", changed);
      instance.destroy();
      panzoomRef.current = null;
    };
  }, [compact]);
  const isTap = (event: ReactMouseEvent<SVGRectElement>) => {
    const pointerStart = pointerStartRef.current;
    pointerStartRef.current = null;
    return (
      !pointerStart ||
      Math.hypot(
        event.clientX - pointerStart.x,
        event.clientY - pointerStart.y,
      ) <= 4
    );
  };

  return (
    <div className="relative isolate overflow-hidden rounded-2xl border border-[#deddd7] bg-white shadow-[0_12px_32px_rgba(25,30,50,0.05)]">
      <div
        className="absolute right-3 top-3 z-10 flex items-center gap-1 rounded-lg border border-[#deddd7] bg-white/92 p-1 shadow-[0_4px_16px_rgba(0,0,0,0.08)]"
        aria-label="Map controls"
      >
        <Button
          className="flex h-8 w-8 items-center justify-center rounded-md border border-[#c8cbd2] p-0 text-[#252d43] hover:bg-[#f1f2f5]"
          aria-label="Zoom out"
          onClick={() => panzoomRef.current?.zoomOut()}
        >
          <Minus size={18} />
        </Button>
        <span className="min-w-[43px] text-center text-xs font-bold text-[#252d43]">
          {Math.round(zoom * 100)}%
        </span>
        <Button
          className="flex h-8 w-8 items-center justify-center rounded-md border border-[#c8cbd2] p-0 text-[#252d43] hover:bg-[#f1f2f5]"
          aria-label="Zoom in"
          onClick={() => panzoomRef.current?.zoomIn()}
        >
          <Plus size={18} />
        </Button>
        <Button
          className="flex h-8 w-8 items-center justify-center rounded-md border border-[#c8cbd2] p-0 text-[#252d43] hover:bg-[#f1f2f5]"
          aria-label="Reset map"
          onClick={() => panzoomRef.current?.reset()}
        >
          <RotateCcw size={18} />
        </Button>
      </div>
      <div
        ref={viewportRef}
        data-testid="seat-map-viewport"
        className={`touch-none overflow-hidden bg-[#edf3f6] ${compact ? "h-[64svh] min-h-[360px] max-h-[640px]" : "aspect-[9/4]"}`}
      >
        <div
          ref={panRef}
          style={compact ? { width: PLAN_WIDTH, height: PLAN_HEIGHT } : undefined}
          className={compact ? "" : "h-full w-full"}
        >
        <svg
          className="block h-full w-full"
          viewBox="0 0 900 400"
          role="group"
          aria-label="Interactive seating map"
          onPointerDownCapture={(event) => {
            pointerStartRef.current = { x: event.clientX, y: event.clientY };
          }}
        >
          <VenueFixtures />
          {seats.map((seat) => {
            const isSelected = selected.has(seat.id);
            const isOwnedHeld = ownedHeld.has(seat.id);
            const disabled = seat.status !== "AVAILABLE" || selectionLocked;
            const style = seatStyle(seat, isSelected, isOwnedHeld);
            const numberFill =
              isSelected || seat.status === "SOLD" || seat.status === "RESERVED" ? "white" : "#172236";
            return (
              <g
                key={seat.id}
                transform={`translate(${seat.x} ${seat.y}) rotate(${seat.rotation})`}
              >
                <rect
                  className={[
                    "outline-none transition-[filter,stroke-width] duration-100 ease-out",
                    style.cursor === "not-allowed"
                      ? "cursor-not-allowed"
                      : "cursor-pointer",
                    !disabled &&
                      "hover:brightness-110 hover:stroke-[#b73520] hover:[stroke-width:1.8]",
                    "focus:stroke-[#081327] focus:[stroke-width:2.2]",
                    style.className,
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  fill={style.fill}
                  stroke={style.stroke}
                  strokeWidth={style.strokeWidth ?? 0.8}
                  data-seat-id={seat.id}
                  x="-5"
                  y="-5.5"
                  width="10"
                  height="11"
                  rx="0.5"
                  role="button"
                  tabIndex={disabled ? -1 : 0}
                  aria-disabled={disabled}
                  aria-pressed={isSelected}
                  aria-label={statusLabel(seat, isSelected, isOwnedHeld)}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!disabled && isTap(event)) onToggle(seat);
                  }}
                  onKeyDown={(event) => {
                    if (
                      !disabled &&
                      (event.key === "Enter" || event.key === " ")
                    ) {
                      event.preventDefault();
                      onToggle(seat);
                    }
                  }}
                />
                <text
                  className="pointer-events-none select-none"
                  fill={numberFill}
                  textAnchor="middle"
                  fontSize={4.5}
                  fontWeight={800}
                  x="0"
                  y="1.6"
                  aria-hidden="true"
                >
                  {seat.seatNumber}
                </text>
              </g>
            );
          })}
        </svg>
        </div>
      </div>
      {compact ? (
        <p className="border-t border-[#deddd7] bg-white px-3 py-2 text-center text-xs text-[#4b5563]">
          Mapu posouvejte tahem a přibližujte dvěma prsty.
        </p>
      ) : null}
    </div>
  );
}
