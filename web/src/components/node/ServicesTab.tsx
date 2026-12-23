import { CircleSlash, Play, RotateCw, ScrollText, Square } from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { pve, pvePath } from "../../lib/api.ts";
import { serviceLevel, serviceName, serviceRisk, sortServices, useServices } from "../../lib/node-queries.ts";
import type { NodeService, ServiceLevel } from "../../lib/node-queries.ts";
import { useIsCluster } from "../../lib/cluster-queries.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import {
  BottomSheet,
  Card,
  ConfirmSheet,
  EmptyState,
  ErrorState,
  Freshness,
  KeyValue,
  ListRow,
  Section,
  SheetAction,
  SkeletonRows,
  StatusBadge,
  StatusDot,
} from "../ui/index.ts";

type Tone = "ok" | "off" | "warn" | "err";
const LEVEL: Record<ServiceLevel, { tone: Tone; word: string }> = {
  failed: { tone: "err", word: "failed" },
  down: { tone: "warn", word: "not running" },
  running: { tone: "ok", word: "running" },
  unused: { tone: "off", word: "not used" },
  off: { tone: "off", word: "disabled" },
  absent: { tone: "off", word: "not installed" },
};

type Command = "start" | "restart" | "stop";
const COMMAND: Record<Command, { label: string; consequence: string }> = {
  start: { label: "Start", consequence: "The service is started now." },
  restart: { label: "Restart", consequence: "The service is stopped and started again. Whatever depends on it is interrupted for a moment." },
  stop: { label: "Stop", consequence: "The service stays down until someone starts it again (or the node reboots, if it is enabled)." },
};

const ServiceRow = memo(function ServiceRow({ s, standalone, onOpen }: { s: NodeService; standalone: boolean; onOpen: (service: string) => void }) {
  const level = serviceLevel(s, standalone);
  const l = LEVEL[level];
  return (
    <ListRow
      onClick={() => onOpen(s.service)}
      leading={<StatusDot tone={l.tone} status={l.word} />}
      title={<span className={level === "absent" ? "text-fg-2" : undefined}>{serviceName(s)}</span>}
      subtitle={s.desc}
      trailing={<span className={level === "failed" ? "text-err" : level === "down" ? "text-warn" : undefined}>{l.word}</span>}
    />
  );
});

export function ServicesTab({ node }: { node: string }) {
  const services = useServices(node);
  const me = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState<string | undefined>();
  const [confirm, setConfirm] = useState<{ s: NodeService; cmd: Command } | undefined>();
  const standalone = !useIsCluster();
  const list = useMemo(() => (services.data ? sortServices(services.data, standalone) : undefined), [services.data, standalone]);

  const current = list?.find((s) => s.service === open);
  const last = useRef<NodeService | undefined>(current);
  if (current) last.current = current;
  const s = current ?? last.current;
  const lastConfirm = useRef(confirm);
  if (confirm) lastConfirm.current = confirm;
  const c = confirm ?? lastConfirm.current;

  if (!list) {
    return services.isError ? (
      <ErrorState error={services.error} onRetry={() => void services.refetch()} retrying={services.isFetching} />
    ) : (
      <Card pad="none">
        <SkeletonRows count={8} />
      </Card>
    );
  }
  if (list.length === 0) return <EmptyState title="No services reported" />;

  const count = (l: ServiceLevel) => list.filter((x) => serviceLevel(x, standalone) === l).length;
  const failed = count("failed");
  const down = count("down");
  const block = mutationBlock(me);
  const level = s ? serviceLevel(s, standalone) : "off";
  const isUp = level === "running";

  const pick = (cmd: Command) => {
    if (!s) return;
    setOpen(undefined);
    setConfirm({ s, cmd });
  };

  return (
    <Section
      title={
        <span className="num normal-case tracking-normal">
          {count("running")} running
          {failed > 0 && <span className="text-err"> · {failed} failed</span>}
          {down > 0 && <span className="text-warn"> · {down} not running</span>}
        </span>
      }
      action={<Freshness className="text-xs" updatedAt={services.dataUpdatedAt} stale={services.isError} />}
    >
      <Card pad="none">
        {list.map((x) => (
          <ServiceRow key={x.service} s={x} standalone={standalone} onOpen={setOpen} />
        ))}
      </Card>

      {s && (
        <BottomSheet pad="none" open={!!current} onClose={() => setOpen(undefined)} title={serviceName(s)} subtitle={s.desc}>
          <div className="flex flex-wrap gap-2 px-gutter pb-3">
            <StatusBadge tone={LEVEL[level].tone} label={LEVEL[level].word} />
          </div>
          <KeyValue
            className="border-y border-line"
            items={[
              { label: "State", value: s.state, mono: true },
              { label: "Active", value: s["active-state"], mono: true },
              { label: "Unit file", value: s["unit-state"], mono: true },
            ]}
          />
          {level === "unused" && (
            <p className="px-gutter pt-3 text-13 leading-snug text-fg-2">
              Not used without a cluster: on a standalone node it is expected to be stopped.
            </p>
          )}
          {block && <p className="mx-gutter mt-3 rounded-control bg-warn-soft p-3 text-13 leading-snug text-warn">{block}</p>}
          <div className="pt-1">
            {level === "absent" ? (
              <SheetAction icon={<CircleSlash size={18} aria-hidden />} label="Not installed" description="This unit does not exist on the node." disabled />
            ) : (
              <>
                {!isUp && (
                  <SheetAction icon={<Play size={18} aria-hidden />} label="Start" description="Start the service now" disabled={!!block} onClick={() => pick("start")} />
                )}
                {isUp && (
                  <SheetAction
                    icon={<RotateCw size={18} aria-hidden />}
                    label="Restart"
                    description="Stop it and start it again"
                    disabled={!!block}
                    onClick={() => pick("restart")}
                  />
                )}
                {isUp && (
                  <SheetAction
                    icon={<Square size={18} aria-hidden />}
                    tone="danger"
                    label="Stop"
                    description="Stays down until started again"
                    disabled={!!block}
                    onClick={() => pick("stop")}
                  />
                )}
              </>
            )}
            <SheetAction
              icon={<ScrollText size={18} aria-hidden />}
              label="View log"
              description="Recent journal lines of this service"
              onClick={() => {
                setOpen(undefined);
                void navigate(`/node?tab=logs&service=${encodeURIComponent(s.service)}`, { replace: true });
              }}
            />
          </div>
        </BottomSheet>
      )}

      {c && (
        <ConfirmSheet
          open={!!confirm}
          onClose={() => setConfirm(undefined)}
          onConfirm={() =>
            runTask(`${COMMAND[c.cmd].label} ${serviceName(c.s)}`, () => pve.post(pvePath("nodes", node, "services", c.s.service, c.cmd)))
          }
          title={`${COMMAND[c.cmd].label} this service?`}
          subject={serviceName(c.s)}
          subjectDetail={`${c.s.desc ?? "systemd service"} on ${node}`}
          message={
            <>
              {COMMAND[c.cmd].consequence}
              {c.cmd !== "start" && serviceRisk(c.s.service) && <span className="mt-1.5 block font-medium text-warn">{serviceRisk(c.s.service)}</span>}
            </>
          }
          confirmLabel={`${COMMAND[c.cmd].label} ${serviceName(c.s)}`}
          tone={c.cmd === "start" ? "default" : "danger"}
          {...(block ? { blocked: block } : {})}
        />
      )}
    </Section>
  );
}
