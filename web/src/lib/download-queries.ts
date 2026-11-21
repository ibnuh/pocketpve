/** Queries behind the download screens (see downloads.ts for the rules). */
import { useQueries, useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { pve, pvePath } from "./api.ts";
import { downloadAccessBlock } from "./downloads.ts";
import type { Appliance, DownloadKind, Privileges } from "./downloads.ts";
import { SLOW_POLL_MS } from "./queries.ts";
import type { StorageVolume } from "./storage-queries.ts";

/** What PVE learns from a HEAD request to the URL. */
export interface UrlMetadata {
  filename?: string;
  size?: number;
  mimetype?: string;
}

export const downloadKeys = {
  metadata: (node: string, url: string) => ["pve", "nodes", node, "query-url-metadata", url] as const,
  aplinfo: (node: string) => ["pve", "nodes", node, "aplinfo"] as const,
  perms: (path: string) => ["pve", "access", "permissions", path] as const,
  content: (node: string, storage: string, content: string) => ["pve", "nodes", node, "storage", storage, "content", content] as const,
};

/** `GET nodes/{node}/query-url-metadata`: the node asks the server for the file name, size
 *  and type. Pass an empty url to skip. */
export function useUrlMetadata(node: string | undefined, url: string, verifyCertificates: boolean): UseQueryResult<UrlMetadata> {
  return useQuery({
    queryKey: [...downloadKeys.metadata(node ?? "", url), verifyCertificates],
    queryFn: ({ signal }) =>
      pve.get<UrlMetadata>(
        pvePath("nodes", node ?? "", "query-url-metadata"),
        { url, "verify-certificates": verifyCertificates ? undefined : false },
        signal,
      ),
    enabled: !!node && url !== "",
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** The node's appliance index (filled by `pveam update`, daily). */
export function useAplinfo(node: string | undefined): UseQueryResult<Appliance[]> {
  return useQuery({
    queryKey: downloadKeys.aplinfo(node ?? ""),
    queryFn: ({ signal }) => pve.get<Appliance[]>(pvePath("nodes", node ?? "", "aplinfo"), undefined, signal),
    enabled: !!node,
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
  });
}

/** One content type on one storage, refreshed slowly (and by runTask after a download). */
export function useStorageContentOf(
  node: string | undefined,
  storage: string | undefined,
  content: string,
): UseQueryResult<StorageVolume[]> {
  return useQuery({
    queryKey: downloadKeys.content(node ?? "", storage ?? "", content),
    queryFn: ({ signal }) =>
      pve.get<StorageVolume[]>(pvePath("nodes", node ?? "", "storage", storage ?? "", "content"), { content }, signal),
    enabled: !!node && !!storage,
    staleTime: 30_000,
    refetchInterval: SLOW_POLL_MS * 4,
  });
}

/** The same content type on several storages at once (the ISO images screen). */
export function useContentOnStorages(node: string | undefined, storages: readonly string[], content: string) {
  return useQueries({
    queries: storages.map((storage) => ({
      queryKey: downloadKeys.content(node ?? "", storage, content),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        pve.get<StorageVolume[]>(pvePath("nodes", node ?? "", "storage", storage, "content"), { content }, signal),
      enabled: !!node,
      staleTime: 30_000,
      refetchInterval: SLOW_POLL_MS * 4,
    })),
  });
}

function usePerms(path: string, enabled: boolean): UseQueryResult<Privileges> {
  return useQuery({
    queryKey: downloadKeys.perms(path),
    queryFn: async ({ signal }) => {
      const all = await pve.get<Record<string, Privileges>>(pvePath("access", "permissions"), { path }, signal);
      return all[path] ?? {};
    },
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** Whether the API token may download to this storage: undefined while unknown or when it
 *  may, otherwise the reason. When the permission lookup itself fails the action stays
 *  available and PVE's own answer decides. */
export function useDownloadAccess(kind: DownloadKind, node: string | undefined, storage: string | undefined): string | undefined {
  const on = !!node && !!storage;
  const root = usePerms("/", on && kind === "url");
  const nodePerms = usePerms(`/nodes/${node ?? ""}`, on && kind !== "template");
  const st = usePerms(`/storage/${storage ?? ""}`, on);
  if (!on || !st.data) return undefined;
  if (kind === "url" && !root.data) return undefined;
  if (kind !== "template" && !nodePerms.data) return undefined;
  return downloadAccessBlock(kind, { root: root.data, node: nodePerms.data, storage: st.data }, storage);
}
