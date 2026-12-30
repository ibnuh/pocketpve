/** "Updates in containers" at `desk:`: one row per container, its update sheet in a drawer.
 *  The states without a table are those of the phone's section. Loaded lazily. */
import { ListRestart, RefreshCw } from "lucide-react";
import { useState } from "react";
import { checkAll, checkCt, ctSummary, useCheckAll, useChecking, useCtList, useCtResult } from "../../lib/ct-updates.ts";
import type { CtContainer, CtResult } from "../../lib/ct-updates.ts";
import { useLast } from "../../lib/hooks.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { CtUpdatesSection, Detail } from "../guest/CtUpdates.tsx";
import { BottomSheet, Button, DataTable, IconButton, Section } from "../ui/index.ts";

type Ct = CtContainer & { result: CtResult | null };

const dash = <span className="text-fg-3">-</span>;

/** Each cell reads its container's result: the same query, asked for once. */
function Updates({ ct }: { ct: Ct }) {
  const q = useCtResult(ct.vmid, true, ct.result);
  const checking = useChecking().has(ct.vmid);
  const r = q.data?.result;
  return <span className="num">{checking ? "Checking…" : r ? ctSummary(r) : q.isError ? "Could not read" : "Reading…"}</span>;
}

function Security({ ct }: { ct: Ct }) {
  const r = useCtResult(ct.vmid, true, ct.result).data?.result;
  return r?.security ? <span className="num text-warn">{r.security} security</span> : dash;
}

function Note({ ct }: { ct: Ct }) {
  const r = useCtResult(ct.vmid, true, ct.result).data?.result;
  return (
    <>
      {r?.rebootRequired && <span className="text-warn">restart needed</span>}
      {r?.rebootRequired && ct.protected && " · "}
      {ct.protected && "protected"}
      {!r?.rebootRequired && !ct.protected && dash}
    </>
  );
}

function Drawer({ ct, node, open, onClose }: { ct: Ct; node: string; open: boolean; onClose: () => void }) {
  const q = useCtResult(ct.vmid, true, ct.result);
  return (
    <BottomSheet desktopMode="drawer" open={open} onClose={onClose} title={ct.name} subtitle={<span className="num">CT {ct.vmid}</span>}>
      <Detail ct={ct} node={node} from="node" q={q} />
    </BottomSheet>
  );
}

export function CtUpdatesTable({ node }: { node: string }) {
  const me = useSession();
  const enabled = !!me?.features.ctUpdates;
  const list = useCtList(enabled);
  const all = useCheckAll();
  const checking = useChecking();
  const data = list.data;
  const [open, setOpen] = useState<number | undefined>();
  const shown = useLast(open);
  const here = data?.available && data.node === node ? data.containers : undefined;
  const loading = enabled && !data && !list.isError;

  if (!loading && !here?.length) return <CtUpdatesSection node={node} />;

  const containers: Ct[] | undefined = here;
  const checkable = (containers ?? []).filter((c) => !c.protected);
  const readOnly = !!me?.readOnly;
  const current = containers?.find((c) => c.vmid === shown);
  return (
    <Section
      title="Updates in containers"
      action={
        <span className="flex items-center gap-3">
          {all && (
            <span role="status" className="num text-xs text-fg-2">
              Checked {all.done} of {all.total}
            </span>
          )}
          {readOnly && <span className="text-xs text-warn">{mutationBlock(me)}</span>}
          <Button
            size="sm"
            icon={<ListRestart size={16} aria-hidden />}
            loading={!!all}
            disabled={readOnly || checkable.length === 0}
            onClick={() => void checkAll(checkable.map((c) => c.vmid))}
          >
            Check all for updates
          </Button>
        </span>
      }
    >
      <DataTable
        label="Updates in containers"
        rows={containers}
        skeleton={3}
        rowKey={(c) => String(c.vmid)}
        onOpen={(c) => setOpen(c.vmid)}
        columns={[
          { key: "name", label: "Container", className: "w-56", sort: (c) => c.name, render: (c) => c.name },
          { key: "vmid", label: "CT", className: "w-20", sort: (c) => String(c.vmid), render: (c) => <span className="num">{c.vmid}</span> },
          { key: "updates", label: "Updates", render: (c) => <Updates ct={c} /> },
          { key: "security", label: "Security", className: "w-32", render: (c) => <Security ct={c} /> },
          { key: "note", label: "Note", render: (c) => <Note ct={c} /> },
        ]}
        actionsClass="w-16"
        actions={(c) => (
          <IconButton
            label={`Check ${c.name} for updates`}
            icon={<RefreshCw size={16} />}
            className="size-8"
            disabled={!!mutationBlock(me, c.vmid) || checking.has(c.vmid)}
            onClick={() => void checkCt(c.vmid)}
          />
        )}
      />
      <p className="mt-2 px-1 text-13 leading-snug text-fg-3">Virtual machines are not covered: update a VM from inside it, for example in its console.</p>
      {current && <Drawer ct={current} node={node} open={open !== undefined} onClose={() => setOpen(undefined)} />}
    </Section>
  );
}
