import { useCallback, useEffect, useState } from 'react';

import { useFetchClient } from '@strapi/strapi/admin';

import { PLUGIN_ID } from '../pluginId';

export type Hostnames = {
  /** Where the tenant's Strapi is */
  hostname: string;
  /** Others that belong to the tenant, only for looking it up */
  associatedHostnames: string[];
};

export type TenantChanges = Hostnames & {
  /** Settings to have instead of the shared ones, like in the config folder */
  config?: Record<string, unknown>;
};

export type Tenant = Hostnames & {
  id: string;
  status: 'provisioning' | 'ready' | 'failed' | 'paused' | 'deleted' | 'purging';
  error: string | null;
  /** Whether a server started to set it up, but never finished */
  isInterrupted: boolean;
  /** Whether a server is still updating it after a change, while it keeps running */
  isUpdating: boolean;
  /** Whether it has never been ready. Deleting it then removes it straight away */
  isUnused: boolean;
  /** When a deleted tenant is removed for good */
  purgeAt: string | null;
  /** Which settings it has instead of the shared ones */
  configPaths: string[];
  /** The plugins that are off for this tenant */
  disabledPlugins: string[];
};

export type Plugin = { name: string; displayName: string };

export type NewTenant = TenantChanges & {
  id: string;
  admin: { email: string; firstname: string; lastname: string; password?: string };
};

type TenantList = {
  tenants: Tenant[];
  /** How long a tenant can be restored after it was deleted */
  keepDeletedForDays: number;
};

const POLL_MS = 2000;
// A server that hangs never says that something is wrong
const MAX_WAIT_MS = 10_000;

/** Loads the tenants, and keeps the list up to date while any of them are being set up */
export const useTenants = () => {
  const { get, post, put, del } = useFetchClient();
  const [list, setList] = useState<TenantList>();
  const [problems, setProblems] = useState<Record<string, string>>({});
  // Goes up when something was changed, because a problem can be over then
  const [changes, setChanges] = useState(0);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [hasFailed, setHasFailed] = useState(false);

  const reload = useCallback(async () => {
    try {
      const { data } = await get<{ data: Tenant[]; meta: Omit<TenantList, 'tenants'> }>(
        `/${PLUGIN_ID}/tenants`,
        { signal: AbortSignal.timeout(MAX_WAIT_MS) }
      );
      setList({ tenants: data.data, ...data.meta });
      setHasFailed(false);
    } catch {
      setHasFailed(true);
    }
  }, [get]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    get<{ data: Plugin[] }>(`/${PLUGIN_ID}/plugins`)
      .then(({ data }) => setPlugins(data.data))
      // The rest of a tenant can still be changed
      .catch(() => setPlugins([]));
  }, [get]);

  // Nothing is working on one that was interrupted, so there is nothing to wait for
  const isBusy =
    list?.tenants.some(
      ({ status, isInterrupted, isUpdating }) =>
        (status === 'provisioning' && !isInterrupted) || status === 'purging' || isUpdating
    ) ?? false;
  const isOutdated = list !== undefined && hasFailed;
  const isWaiting = isBusy || isOutdated;
  useEffect(() => {
    if (!isWaiting) return;
    let timer: number | undefined;
    let isStopped = false;
    const waitAndReload = () => {
      timer = window.setTimeout(async () => {
        await reload();
        if (!isStopped) waitAndReload();
      }, POLL_MS);
    };
    waitAndReload();
    return () => {
      isStopped = true;
      window.clearTimeout(timer);
    };
  }, [isWaiting, reload]);

  // Not each time the list is loaded, because this looks at the database of every tenant. Also not only when
  // nothing is busy, because that would hide the problems of the others in the meantime.
  const canAsk = list !== undefined && !isOutdated;
  useEffect(() => {
    if (!canAsk) return;
    // An older answer can arrive after a newer one
    let isLatest = true;
    const save = (found: { id: string; problem: string }[]) => {
      if (isLatest) setProblems(Object.fromEntries(found.map(({ id, problem }) => [id, problem])));
    };
    get<{ data: { id: string; problem: string }[] }>(`/${PLUGIN_ID}/problems`)
      .then(({ data }) => save(data.data))
      // The list itself is still right
      .catch(() => save([]));
    return () => {
      isLatest = false;
    };
  }, [get, canAsk, isBusy, changes]);

  const reloadAfterChange = async () => {
    await reload();
    setChanges((previous) => previous + 1);
  };

  /** Returns the link for the first admin user, unless the tenant was created with their password */
  const create = async (tenant: NewTenant): Promise<string | undefined> => {
    const { data } = await post<{ data: { registrationUrl?: string } }>(
      `/${PLUGIN_ID}/tenants`,
      tenant
    );
    await reloadAfterChange();
    return data.data.registrationUrl;
  };

  const update = async (id: string, changes: TenantChanges) => {
    await put(`/${PLUGIN_ID}/tenants/${id}`, changes);
    await reloadAfterChange();
  };

  const change = async (id: string, action: 'retry' | 'pause' | 'resume' | 'restore') => {
    await post(`/${PLUGIN_ID}/tenants/${id}/${action}`);
    await reloadAfterChange();
  };

  const remove = async (id: string) => {
    await del(`/${PLUGIN_ID}/tenants/${id}`);
    await reloadAfterChange();
  };

  /** Returns a link that signs this user in to the tenant */
  const open = async (id: string): Promise<string> => {
    const { data } = await post<{ data: { url: string } }>(`/${PLUGIN_ID}/tenants/${id}/open`);
    return data.data.url;
  };

  return {
    list,
    problems,
    plugins,
    hasFailed,
    /** Whether the list can have changed since, because Strapi doesn't answer */
    isOutdated,
    create,
    update,
    change,
    remove,
    open,
  };
};
