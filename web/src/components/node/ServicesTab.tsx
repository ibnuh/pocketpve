import { CircleSlash, Play, RotateCw, ScrollText, Square } from "lucide-react";
import { memo, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { pve, pvePath } from "../../lib/api.ts";
import { useLast } from "../../lib/hooks.ts";
import { serviceLevel, serviceName, serviceRisk, sortServices, stopIsOneWay, useServices } from "../../lib/node-queries.ts";
import type { NodeService, ServiceLevel } from "../../lib/node-queries.ts";
import { useIsCluster } from "../../lib/cluster-queries.ts";
import { useDesk } from "../../lib/media.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { runTask } from "../../lib/tasks.ts";
import {
  BottomSheet,
  Card,
  ConfirmSheet,
  DataTable,
  EmptyState,
  ErrorState,
  Freshness,
  Gap,
  IconButton,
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
      // Running is the normal case and the dot says it.
      trailing={level === "running" ? undefined : <span className={level === "failed" ? "text-err" : level === "down" ? "text-warn" : undefined}>{l.word}</span>}
      chevron
    />
  );
});

/** Every service on one line, with its commands at the end of the row. */
function ServiceTable({ rows, standalone, blocked, onOpen, onCommand, onLog }: { rows: NodeService[] | undefined; standalone: boolean; blocked: boolean; onOpen: (service: string) => void; onCommand: (s: NodeService, cmd: Command) => void; onLog: (service: string) => void }) {
  const button = (s: NodeService, label: string, icon: ReactNode, onClick: () => void, disabled = false) => (
    <IconButton label={`${label} ${serviceName(s)}`} icon={icon} className="size-8" onClick={onClick} disabled={disabled} />
  );
  return (
    <DataTable
      label="Services"
      rows={rows}
      rowKey={(s) => s.service}
      onOpen={(s) => onOpen(s.service)}
      muted={(s) => ["unused", "off", "absent"].includes(serviceLevel(s, standalone))}
      skeleton={12}
      columns={[
        {
          key: "name",
          label: "Service",
          className: "w-64",
          sort: serviceName,
          render: (s) => {
            const l = LEVEL[serviceLevel(s, standalone)];
            return (
              <span className="flex items-center gap-2.5">
                <StatusDot tone={l.tone} status={l.word} />
                <span className="truncate">{serviceName(s)}</span>
              </span>
            );
          },
        },
        {
          key: "state",
          label: "State",
          className: "w-32",
          sort: (s) => LEVEL[serviceLevel(s, standalone)].word,
          render: (s) => {
            const level = serviceLevel(s, standalone);
            return <span className={level === "failed" ? "text-err" : level === "down" ? "text-warn" : undefined}>{LEVEL[level].word}</span>;
          },
        },
        { key: "unit", label: "At boot", className: "w-28", sort: (s) => s["unit-state"], render: (s) => s["unit-state"] },
        { key: "desc", label: "Description", render: (s) => s.desc },
      ]}
      actionsClass="w-32"
      actions={(s) => {
        const level = serviceLevel(s, standalone);
        return (
          <>
            {level === "running" ? (
              <>
                {button(s, "Restart", <RotateCw size={16} />, () => onCommand(s, "restart"), blocked)}
                {button(s, "Stop", <Square size={16} />, () => onCommand(s, "stop"), blocked)}
              </>
            ) : (
              level !== "absent" && button(s, "Start", <Play size={16} />, () => onCommand(s, "start"), blocked)
            )}
            {button(s, "Log of", <ScrollText size={16} />, () => onLog(s.service))}
          </>
        );
      }}
    />
  );
}

export function ServicesTab({ node }: { node: string }) {
  const services = useServices(node);
  const me = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState<string | undefined>();
  const [confirm, setConfirm] = useState<{ s: NodeService; cmd: Command } | undefined>();
  const desk = useDesk();
  const standalone = !useIsCluster();
  const list = useMemo(() => (services.data ? sortServices(services.data, standalone) : undefined), [services.data, standalone]);

  const current = list?.find((s) => s.service === open);
  const s = useLast(current);
  const c = useLast(confirm);

  if (!list) {
    return services.isError ? (
      <ErrorState error={services.error} onRetry={() => void services.refetch()} retrying={services.isFetching} />
    ) : desk ? (
      <ServiceTable rows={undefined} standalone={standalone} blocked onOpen={setOpen} onCommand={() => {}} onLog={() => {}} />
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

  const openLog = (service: string) => {
    setOpen(undefined);
    void navigate(`/node?tab=logs&service=${encodeURIComponent(service)}`, { replace: true });
  };

  return (
    <Section
      title={
        <span className="num">
          {count("running")} running
          {failed > 0 && <span className="text-err"><Gap />{failed} failed</span>}
          {down > 0 && <span className="text-warn"><Gap />{down} not running</span>}
        </span>
      }
      action={<Freshness className="text-xs" updatedAt={services.dataUpdatedAt} stale={services.isError} />}
    >
      {desk ? (
        <ServiceTable rows={list} standalone={standalone} blocked={!!block} onOpen={setOpen} onCommand={(x, cmd) => setConfirm({ s: x, cmd })} onLog={openLog} />
      ) : (
        <Card pad="none">
          {list.map((x) => (
            <ServiceRow key={x.service} s={x} standalone={standalone} onOpen={setOpen} />
          ))}
        </Card>
      )}

      {s && (
        <BottomSheet pad="none" desktopMode="drawer" open={!!current} onClose={() => setOpen(undefined)} title={serviceName(s)} subtitle={s.desc}>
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
                  <SheetAction icon={<Play size={18} aria-hidden />} label="Start" disabled={!!block} onClick={() => pick("start")} />
                )}
                {isUp && (
                  <SheetAction
                    icon={<RotateCw size={18} aria-hidden />}
                    label="Restart"
                    disabled={!!block}
                    onClick={() => pick("restart")}
                  />
                )}
                {isUp && (
                  <SheetAction
                    icon={<Square size={18} aria-hidden />}
                    tone="danger"
                    label="Stop"
                    disabled={!!block}
                    onClick={() => pick("stop")}
                  />
                )}
              </>
            )}
            <SheetAction
              icon={<ScrollText size={18} aria-hidden />}
              label="View log"
              onClick={() => openLog(s.service)}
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
              {c.cmd === "stop" && stopIsOneWay(c.s.service) && (
                <span className="mt-1.5 block font-medium text-err">PocketPVE cannot start it again: that takes SSH or a console on the host.</span>
              )}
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
