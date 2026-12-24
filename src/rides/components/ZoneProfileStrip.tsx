import { COGGAN_POWER_ZONES } from "../../metrics/display";
import { targetZone, type Step, type ZoneNumber } from "../../ridePlans";
import { INK, zoneColors } from "../charts/palette";

/** The ride screens' zone palette (`zoneColors` over `COGGAN_POWER_ZONES`, as Training and ZoneBars use), Z1 first. */
export const PLAN_ZONE_COLORS: readonly string[] = zoneColors(COGGAN_POWER_ZONES.zones.length);

/** The colour of zone 1–7. */
export const planZoneColor = (zone: ZoneNumber): string => PLAN_ZONE_COLORS[zone - 1];

/** The zone a step counts toward, or null when it has no power target. */
export const stepZone = (step: Pick<Step, "power">): ZoneNumber | null => (step.power ? targetZone(step.power) : null);

const VIEW_W = 1000;
const VIEW_H = 100;
/** Height of a step with no power target, as a share of the full height (below Z1's 1/7). */
const NO_POWER_HEIGHT = 0.08;

/**
 * One bar per flattened step: width by duration, height and colour by zone, a low grey bar for a
 * step with no power target. `progress` (0..1) draws a position marker.
 */
export function ZoneProfileStrip({
  steps,
  progress,
  className = "h-10 w-full",
  label = "Zone profile",
}: {
  steps: readonly Step[];
  progress?: number;
  className?: string;
  label?: string;
}) {
  const total = steps.reduce((t, s) => t + s.duration_s, 0);
  const x = (s: number) => (total > 0 ? (s / total) * VIEW_W : 0);
  const marker = progress === undefined || !Number.isFinite(progress) ? null : Math.min(1, Math.max(0, progress)) * VIEW_W;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
      preserveAspectRatio="none"
      className={className}
      data-testid="zone-profile-strip"
    >
      {steps.map((s) => {
        const zone = stepZone(s);
        const h = (zone === null ? NO_POWER_HEIGHT : zone / 7) * VIEW_H;
        return (
          <rect
            key={s.index}
            x={x(s.start_s)}
            y={VIEW_H - h}
            width={Math.max(0, x(s.duration_s))}
            height={h}
            fill={zone === null ? INK.neutral : planZoneColor(zone)}
            data-zone={zone ?? "none"}
          />
        );
      })}
      {marker !== null && (
        <line
          x1={marker}
          x2={marker}
          y1={0}
          y2={VIEW_H}
          stroke={INK.primary}
          strokeWidth={3}
          vectorEffect="non-scaling-stroke"
          data-testid="zone-profile-marker"
        />
      )}
    </svg>
  );
}
