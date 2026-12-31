/** The Overview's temperatures: the newest sensor readings on one scale, or how to get them. */
import { Download, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { app, errorMessage } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { sameSession } from "../../lib/host-memory.ts";
import type { SensorReading, Sensors } from "../../lib/pve-types.ts";
import { mutationBlock, qk, queryClient, useSensors, useSession } from "../../lib/queries.ts";
import { tempLevel, threshold } from "../../lib/temp-level.ts";
import { toast } from "../../lib/toast.ts";
import { Button, Card, ConfirmSheet, ErrorState, Section, Skeleton } from "../ui/index.ts";

const SCALE_MIN = 20;

function chipName(chip: string): string {
  if (/^(coretemp|k10temp|zenpower|cpu_thermal)/.test(chip)) return "CPU";
  if (/^nvme/.test(chip)) return "NVMe drive";
  if (/^(drivetemp|scsi)/.test(chip)) return "Drive";
  if (/^jc42/.test(chip)) return "Memory module";
  if (/^acpitz/.test(chip)) return "ACPI thermal zone";
  if (/^(r8169|igc|igb|ixgbe|mlx|iwlwifi|e1000)/.test(chip)) return "Network adapter";
  if (/wmi|^(nct|it8|f71|w83|asus|gigabyte)/.test(chip)) return "Mainboard";
  if (/^(amdgpu|nouveau|nvidia|radeon|i915)/.test(chip)) return "GPU";
  return "Sensor";
}

function TempCell({ r, max }: { r: SensorReading; max: number }) {
  const level = tempLevel(r);
  const pos = (t: number) => `${Math.min(100, Math.max(0, ((t - SCALE_MIN) / (max - SCALE_MIN)) * 100))}%`;
  const high = threshold(r.high);
  const crit = threshold(r.crit);
  const limits = [high !== undefined ? `high ${Math.round(high)}°` : "", crit !== undefined && crit !== high ? `critical ${Math.round(crit)}°` : ""]
    .filter(Boolean)
    .join(", ");
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate text-13 text-fg-2">{r.label}</span>
        <span className={cx("num flex shrink-0 items-center gap-1 text-13 font-semibold", level === "crit" ? "text-err" : level === "warn" ? "text-warn" : "text-fg")}>
          {level !== "normal" && <TriangleAlert size={12} aria-label={level === "crit" ? "critical" : "warning"} />}
          {r.temp.toFixed(r.temp >= 100 ? 0 : 1).replace(/\.0$/, "")}°
        </span>
      </div>
      <div
        role="meter"
        aria-label={`${r.label} temperature`}
        aria-valuemin={SCALE_MIN}
        aria-valuemax={max}
        aria-valuenow={Math.round(r.temp)}
        aria-valuetext={`${Math.round(r.temp)} °C${limits ? ` (${limits})` : ""}`}
        title={limits || undefined}
        className="relative mt-1.5 h-1.5"
      >
        <div className="absolute inset-0 overflow-hidden rounded-full bg-track">
          <div
            className={cx("h-full rounded-full", level === "crit" ? "bg-err" : level === "warn" ? "bg-warn" : "bg-accent")}
            style={{ width: pos(r.temp) }}
          />
        </div>
        {/* Threshold ticks: where "high" and "critical" start on this scale. */}
        {high !== undefined && <span aria-hidden className="absolute -inset-y-[3px] w-0.5 rounded-full bg-warn" style={{ left: pos(high) }} />}
        {crit !== undefined && crit !== high && (
          <span aria-hidden className="absolute -inset-y-[3px] w-0.5 rounded-full bg-err" style={{ left: pos(crit) }} />
        )}
      </div>
    </div>
  );
}

/** lm-sensors is missing on the host: offer to install it over SSH, after a confirmation. */
function InstallSensors({ node }: { node: string }) {
  const me = useSession();
  const block = mutationBlock(me);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const install = async () => {
    setBusy(true);
    try {
      const current = sameSession();
      const result = await app.post<Sensors>("host/sensors/install");
      if (current()) queryClient.setQueryData(qk.sensors, result);
      toast(result.available ? "lm-sensors installed" : "lm-sensors installed, but no temperature sensors were found", {
        tone: result.available ? "ok" : "info",
      });
    } catch (e) {
      toast("Could not install lm-sensors", { tone: "error", detail: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Temperatures">
      <Card>
        <p className="text-13 leading-relaxed text-fg-2">
          <span className="font-mono">lm-sensors</span> is not installed on <span className="font-mono">{node}</span>, so
          there are no temperature readings. PocketPVE can install it for you over SSH.
        </p>
        <div className="mt-3">
          <Button full loading={busy} disabled={!!block} onClick={() => setConfirm(true)} icon={<Download size={18} aria-hidden />}>
            Install lm-sensors
          </Button>
          {block && <p className="mt-2 text-xs text-fg-3">{block}</p>}
        </div>
      </Card>
      <ConfirmSheet
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={() => void install()}
        title="Install lm-sensors?"
        subject={node}
        subjectDetail="Proxmox host"
        message="Runs apt-get install lm-sensors on the host over SSH. It only adds the package; nothing is restarted."
        confirmLabel="Install"
        {...(block ? { blocked: block } : {})}
      />
    </Section>
  );
}

const LEGEND = (
  <span className="flex items-center gap-3 text-2xs text-fg-2">
    <span className="flex items-center gap-1">
      <span aria-hidden className="h-2.5 w-0.5 rounded-full bg-warn" />
      high
    </span>
    <span className="flex items-center gap-1">
      <span aria-hidden className="h-2.5 w-0.5 rounded-full bg-err" />
      critical
    </span>
  </span>
);

/** Three chips of the height of real ones: CPU, a drive and one more. */
function TemperaturesSkeleton() {
  return (
    <Section title="Temperatures" action={LEGEND}>
      <Card pad="none">
        {[0, 1, 2].map((i) => (
          <div key={i} role="status" aria-label="Loading" className="px-gutter py-3">
            <Skeleton className="mb-2.5 h-[21px] w-40" />
            <Skeleton className="h-[30px] w-full" />
          </div>
        ))}
      </Card>
    </Section>
  );
}

export function Temperatures({ node }: { node: string }) {
  const sensors = useSensors();
  const chips = useMemo(() => {
    const map = new Map<string, SensorReading[]>();
    for (const r of sensors.data?.readings ?? []) {
      if (typeof r.temp !== "number" || !Number.isFinite(r.temp)) continue;
      const list = map.get(r.chip);
      if (list) list.push(r);
      else map.set(r.chip, [r]);
    }
    return [...map.entries()];
  }, [sensors.data]);

  if (!sensors.data) {
    return sensors.isError ? (
      <Section title="Temperatures">
        <Card pad="none">
          <ErrorState error={sensors.error} onRetry={() => void sensors.refetch()} />
        </Card>
      </Section>
    ) : (
      <TemperaturesSkeleton />
    );
  }
  if (sensors.data.reason === "not-installed") return <InstallSensors node={node} />;
  if (!sensors.data.available || chips.length === 0) {
    return (
      <Section title="Temperatures">
        <Card>
          <p className="text-13 leading-relaxed text-fg-2">
            {sensors.data.available
              ? "No temperature sensors were found on the host. Running sensors-detect on the host may find more."
              : sensors.data.reason === "unreachable"
                ? "No readings: the server could not reach the host over SSH."
                : "No readings: the server could not run sensors on the host."}
          </p>
        </Card>
      </Section>
    );
  }
  // One scale for every bar, so lengths compare across chips.
  const max = Math.max(110, ...chips.flatMap(([, list]) => list.flatMap((r) => [r.temp, threshold(r.high) ?? 0, threshold(r.crit) ?? 0]))) + 5;
  return (
    <Section
      title="Temperatures"
      action={LEGEND}
    >
      <Card pad="none">
        {chips.map(([chip, list]) => {
          const hottest = list.reduce((a, b) => (b.temp > a.temp ? b : a));
          return (
            <div key={chip} className="px-gutter py-3">
              <div className="mb-2.5 flex items-baseline gap-2">
                <span className="text-15 font-medium">{chipName(chip)}</span>
                <span className="min-w-0 truncate font-mono text-2xs text-fg-3">{chip}</span>
                {list.length > 1 && <span className="num ml-auto shrink-0 text-xs text-fg-2">max {Math.round(hottest.temp)}°C</span>}
              </div>
              <div className={cx("grid gap-x-5 gap-y-3", list.length > 1 ? "grid-cols-2" : "grid-cols-1")}>
                {list.map((r, i) => (
                  <TempCell key={`${r.label}-${i}`} r={r} max={max} />
                ))}
              </div>
            </div>
          );
        })}
      </Card>
    </Section>
  );
}
