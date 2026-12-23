import { useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, pve, pvePath } from "../../lib/api.ts";
import { formatBytes } from "../../lib/format.ts";
import { useGuestConfig, useNextVmid } from "../../lib/guest-queries.ts";
import { GUEST_KIND, guestName, isRunning } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { toNum, useNodeStorages } from "../../lib/storage-queries.ts";
import { waitForTask } from "../../lib/task-wait.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, Segmented, Select, Switch, TextField } from "../ui/index.ts";
import { cloneBody, cloneDisks, disksBytes, dnsNameError, linkedCloneBlock, storagesFor } from "./create.ts";
import { diskContent, fitsStorage, vmidError } from "./restore.ts";
import { Notice } from "./shared.tsx";

/** Same-storage choice for a full clone: every disk stays on the storage it is on. */
const SAME = "";

/** Start the clone once its task has finished well (PVE's clone cannot start it). */
async function startWhenDone(upid: string, node: string, type: GuestResource["type"], vmid: number): Promise<void> {
  if (!(await waitForTask(upid))) return;
  await runTask(`Start ${GUEST_KIND[type].short} ${vmid}`, () => pve.post(pvePath("nodes", node, type, vmid, "status", "start")));
}

/**
 * Clone a guest on its node: a new VMID, a name, linked (templates on storage that can
 * share disks) or full (optionally onto another storage), and start-after. The source is
 * only read, so a protected guest may be cloned; the new id must not be protected and
 * read-only mode refuses everything, both checked by the server and shown here up front.
 */
export function CloneSheet({ guest, onClose }: { guest: GuestResource | undefined; onClose: () => void }) {
  const me = useSession();
  const guests = useGuests();
  const last = useRef(guest);
  if (guest) last.current = guest;
  const g = guest ?? last.current;
  const open = !!guest;

  const used = useMemo(() => (guests.data ?? []).map((x) => x.vmid), [guests.data]);
  const nextId = useNextVmid(open);
  const cfg = useGuestConfig(open && g ? { node: g.node, type: g.type, vmid: g.vmid } : undefined);
  const storagesQ = useNodeStorages(open ? g?.node : undefined);

  const [vmidText, setVmidText] = useState("");
  const [vmidTouched, setVmidTouched] = useState(false);
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"linked" | "full">("full");
  const [modeTouched, setModeTouched] = useState(false);
  const [storage, setStorage] = useState(SAME);
  const [start, setStart] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpen.current = false;
      return;
    }
    if (wasOpen.current) return;
    wasOpen.current = true;
    setVmidText("");
    setVmidTouched(false);
    setName("");
    setMode("full");
    setModeTouched(false);
    setStorage(SAME);
    setStart(false);
    setBusy(false);
    setError(undefined);
  }, [open]);

  useEffect(() => {
    if (open && !vmidTouched && nextId.data !== undefined) setVmidText(String(nextId.data));
  }, [open, vmidTouched, nextId.data]);

  const disks = useMemo(() => (g ? cloneDisks(g.type, cfg.data) : []), [g, cfg.data]);
  const template = !!g?.template;
  const linkedBlock = !template
    ? "Only a template can be linked-cloned."
    : !cfg.data
      ? "Reading the template's disks…"
      : linkedCloneBlock(g?.type ?? "qemu", true, disks, storagesQ.data);
  // A template on suitable storage starts as a linked clone, like PVE's own dialog.
  useEffect(() => {
    if (open && !modeTouched) setMode(template && !linkedBlock ? "linked" : "full");
  }, [open, modeTouched, template, linkedBlock]);

  if (!g) return null;
  const kind = GUEST_KIND[g.type];
  const effMode = linkedBlock ? "full" : mode;
  const vErr = vmidError(vmidText, used);
  const vmid = vErr ? undefined : Number(vmidText.trim());
  const nErr = dnsNameError(name, false);
  const block = mutationBlock(me, vmid);
  const sourceProtected = !!me?.protectedVmids.includes(g.vmid);
  const targets = storagesFor(storagesQ.data, diskContent(g.type));
  const need = disksBytes(disks);
  const picked = targets.find((s) => s.storage === storage);
  const fits = effMode === "full" && storage !== SAME ? fitsStorage(picked, need) : undefined;
  const formBlock = block ?? vErr ?? nErr;
  const label = vmid !== undefined ? `${kind.short} ${vmid}` : kind.short;

  const submit = async () => {
    if (formBlock || busy || vmid === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const body = cloneBody({ type: g.type, newid: vmid, name, full: effMode === "full", storage });
      const upid = await runTask(`Clone ${guestName(g)} to ${kind.short} ${vmid}`, () => pve.post<string>(pvePath("nodes", g.node, g.type, g.vmid, "clone"), body), {
        rethrow: true,
      });
      if (start && typeof upid === "string") void startWhenDone(upid, g.node, g.type, vmid);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const storageOptions = [
    { value: SAME, label: "Same as the source" },
    ...targets.map((s) => ({ value: s.storage, label: `${s.storage}${toNum(s.avail) !== undefined ? ` (${formatBytes(toNum(s.avail))} free)` : ""}` })),
  ];

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title={`Clone ${guestName(g)}`}
      subtitle={
        <span className="num">
          {template ? "Template" : kind.long} {g.vmid} on {g.node}
        </span>
      }
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" full loading={busy} disabled={!!formBlock} onClick={() => void submit()}>
            Clone to {label}
          </Button>
        </div>
      }
    >
      <div className="space-y-4 pb-2">
        {block && <Notice tone="blocked">{block}</Notice>}
        {sourceProtected && !block && <Notice>{guestName(g)} is protected. Cloning only reads it; the clone is a new guest you can change freely.</Notice>}
        {error && <Notice tone="warn" copyable>{error}</Notice>}

        <TextField
          label="New VMID"
          value={vmidText}
          onChange={(v) => {
            setVmidTouched(true);
            setVmidText(v);
          }}
          error={vmidText ? vErr : undefined}
          hint={nextId.isFetching && !vmidTouched ? "Asking the cluster for the next free id…" : "Must not be in use anywhere in the cluster."}
          inputMode="numeric"
          mono
          autoComplete="off"
        />
        <TextField
          label={g.type === "qemu" ? "Name (optional)" : "Hostname (optional)"}
          value={name}
          onChange={setName}
          error={nErr}
          hint={`Empty names it "Copy-of-${g.name ?? kind.short}".`}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          mono
        />

        <div>
          <div className="mb-1.5 text-13 font-medium text-fg-2">Clone mode</div>
          <Segmented
            label="Clone mode"
            className="flex w-full"
            value={effMode}
            onChange={(m) => {
              setModeTouched(true);
              setMode(m);
            }}
            items={[
              { value: "linked", label: "Linked", disabled: !!linkedBlock },
              { value: "full", label: "Full" },
            ]}
          />
          <p className="mt-1.5 text-13 text-fg-3">
            {effMode === "linked"
              ? "Shares the template's disks and stores only the changes: quick and small, but the template cannot be deleted while the clone exists."
              : template && cfg.data && storagesQ.data && linkedBlock
                ? `A full, independent copy. Linked is not available: ${linkedBlock}`
                : "A full, independent copy of every disk."}
          </p>
        </div>

        {effMode === "full" && (
          <Select
            label="Target storage"
            value={storage}
            onChange={setStorage}
            options={storageOptions}
            hint={need !== undefined ? `The disks are ${formatBytes(need)} in total.` : undefined}
            error={fits === false ? `Only ${formatBytes(toNum(picked?.avail))} free on ${storage}: the clone may fail.` : undefined}
          />
        )}

        {!template && isRunning(g) && g.type === "lxc" && (
          <Notice tone="warn">The container is running. Proxmox may refuse to clone a running container; shut it down first if it does.</Notice>
        )}

        <Switch label="Start after cloning" description="Boot the new guest when the clone task has finished." checked={start} onChange={setStart} />
      </div>
    </BottomSheet>
  );
}
