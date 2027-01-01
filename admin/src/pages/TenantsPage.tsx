import { useState } from 'react';

import {
  Box,
  Button,
  Dialog,
  EmptyStateLayout,
  Flex,
  Status,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
  Typography,
} from '@strapi/design-system';
import { Plus, Trash } from '@strapi/icons';
import { Layouts, Page, useNotification, useRBAC } from '@strapi/strapi/admin';
import { useIntl } from 'react-intl';

import { CreateTenantModal } from '../components/CreateTenantModal';
import { EditTenantModal } from '../components/EditTenantModal';
import { PERMISSIONS } from '../permissions';
import en from '../translations/en.json';
import { getTranslation } from '../utils/getTranslation';
import { useTenants } from '../utils/useTenants';

// Types
import type { Tenant } from '../utils/useTenants';

const STATUS_VARIANTS = {
  provisioning: 'secondary',
  ready: 'success',
  failed: 'danger',
  paused: 'warning',
  deleted: 'neutral',
  purging: 'neutral',
} as const satisfies Record<Tenant['status'], string>;

/** What can be done with a tenant, and the permission that it needs */
const CHANGES = {
  provisioning: undefined,
  ready: { action: 'pause', permission: 'canPause' },
  failed: { action: 'retry', permission: 'canCreate' },
  paused: { action: 'resume', permission: 'canPause' },
  deleted: { action: 'restore', permission: 'canDelete' },
  purging: undefined,
} as const satisfies Record<Tenant['status'], object | undefined>;

/** While a tenant is in one of these, it can be edited and deleted */
const SETTLED: Tenant['status'][] = ['ready', 'paused', 'failed'];

const COLUMNS = ['table.id', 'table.hostnames', 'table.status', 'table.actions'] as const;

const TenantsPage = () => {
  const { formatMessage, formatDate } = useIntl();
  const { toggleNotification } = useNotification();
  const { allowedActions } = useRBAC(PERMISSIONS);
  const { tenants, problems, plugins, hasFailed, create, update, change, remove, open } =
    useTenants();
  const [isCreating, setIsCreating] = useState(false);
  const [editing, setEditing] = useState<Tenant>();
  const [deleting, setDeleting] = useState<Tenant>();
  const [busyId, setBusyId] = useState<string>();

  const translate = (id: keyof typeof en, values?: Record<string, string>) =>
    formatMessage({ id: getTranslation(id), defaultMessage: en[id] }, values);

  const perform = async (id: string, action: () => Promise<void>) => {
    setBusyId(id);
    try {
      await action();
    } catch (error) {
      toggleNotification({
        type: 'danger',
        message: error instanceof Error ? error.message : translate('error.unknown'),
      });
    } finally {
      setBusyId(undefined);
    }
  };

  if (hasFailed && !tenants) return <Page.Error />;
  if (!tenants) return <Page.Loading />;

  const renderActions = (tenant: Tenant) => {
    const { id, status, isInterrupted } = tenant;
    const next = CHANGES[isInterrupted ? 'failed' : status];
    const isBusy = busyId === id;

    return (
      <Flex gap={2}>
        {status === 'ready' && allowedActions.canOpen && (
          <Button
            variant="secondary"
            size="S"
            disabled={isBusy}
            onClick={() => perform(id, async () => window.location.assign(await open(id)))}
          >
            {translate('action.open')}
          </Button>
        )}
        {SETTLED.includes(status) && allowedActions.canUpdate && (
          <Button variant="tertiary" size="S" disabled={isBusy} onClick={() => setEditing(tenant)}>
            {translate('action.edit')}
          </Button>
        )}
        {next && allowedActions[next.permission] && (
          <Button
            variant="tertiary"
            size="S"
            disabled={isBusy}
            onClick={() => perform(id, () => change(id, next.action))}
          >
            {translate(`action.${next.action}`)}
          </Button>
        )}
        {SETTLED.includes(status) && allowedActions.canDelete && (
          <Button
            variant="danger-light"
            size="S"
            disabled={isBusy}
            onClick={() => setDeleting(tenant)}
          >
            {translate('action.delete')}
          </Button>
        )}
      </Flex>
    );
  };

  const renderStatus = ({ id, status, error, isInterrupted, purgeAt }: Tenant) => {
    const isBroken = status === 'ready' && id in problems;
    // The others can have a problem that is over by now
    const reason = error ?? ((isBroken || isInterrupted) && problems[id]);
    const label = isInterrupted ? 'interrupted' : isBroken ? 'broken' : status;

    return (
      <Flex direction="column" alignItems="flex-start" gap={1}>
        <Status variant={isBroken || isInterrupted ? 'danger' : STATUS_VARIANTS[status]} size="S">
          <Typography variant="omega" fontWeight="semiBold">
            {translate(`status.${label}`)}
          </Typography>
        </Status>
        {status === 'deleted' && purgeAt && (
          <Typography variant="pi" textColor="neutral600">
            {translate('status.purge_at', { date: formatDate(purgeAt, { dateStyle: 'long' }) })}
          </Typography>
        )}
        {reason && (
          // Table cells don't wrap by themselves, so a long reason would push the buttons out of view
          <Box maxWidth="36rem" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
            <Typography variant="pi" textColor="danger600">
              {reason}
            </Typography>
          </Box>
        )}
      </Flex>
    );
  };

  return (
    <Page.Main>
      <Page.Title>{translate('plugin.name')}</Page.Title>
      <Layouts.Header
        title={translate('plugin.name')}
        subtitle={translate('page.subtitle')}
        primaryAction={
          allowedActions.canCreate && (
            <Button startIcon={<Plus />} onClick={() => setIsCreating(true)}>
              {translate('page.create')}
            </Button>
          )
        }
      />
      <Layouts.Content>
        {tenants.length === 0 ? (
          <EmptyStateLayout content={translate('page.empty')} />
        ) : (
          <Table colCount={COLUMNS.length} rowCount={tenants.length + 1}>
            <Thead>
              <Tr>
                {COLUMNS.map((column) => (
                  <Th key={column}>
                    <Typography variant="sigma">{translate(column)}</Typography>
                  </Th>
                ))}
              </Tr>
            </Thead>
            <Tbody>
              {tenants.map((tenant) => (
                <Tr key={tenant.id}>
                  <Td>
                    <Typography fontWeight="semiBold">{tenant.id}</Typography>
                  </Td>
                  <Td>
                    <Typography>{tenant.hostname}</Typography>
                    {tenant.associatedHostnames.length > 0 && (
                      <Typography tag="p" variant="pi" textColor="neutral600">
                        {tenant.associatedHostnames.join(', ')}
                      </Typography>
                    )}
                  </Td>
                  <Td>{renderStatus(tenant)}</Td>
                  <Td>{renderActions(tenant)}</Td>
                </Tr>
              ))}
            </Tbody>
          </Table>
        )}
      </Layouts.Content>
      <Dialog.Root
        open={deleting !== undefined}
        onOpenChange={(isOpen) => !isOpen && setDeleting(undefined)}
      >
        <Dialog.Content>
          <Dialog.Header>{translate('delete.title', { id: deleting?.id ?? '' })}</Dialog.Header>
          <Dialog.Body icon={<Trash fill="danger600" />}>
            {translate(deleting?.isUnused ? 'delete.body_unused' : 'delete.body')}
          </Dialog.Body>
          <Dialog.Footer>
            <Dialog.Cancel>
              <Button fullWidth variant="tertiary">
                {formatMessage({ id: 'app.components.Button.cancel', defaultMessage: 'Cancel' })}
              </Button>
            </Dialog.Cancel>
            <Dialog.Action>
              <Button
                fullWidth
                variant="danger-light"
                onClick={() => deleting && perform(deleting.id, () => remove(deleting.id))}
              >
                {translate('action.delete')}
              </Button>
            </Dialog.Action>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Root>
      {editing && (
        <EditTenantModal
          plugins={plugins}
          tenant={editing}
          onClose={() => setEditing(undefined)}
          onSave={(changes) => update(editing.id, changes)}
        />
      )}
      {isCreating && (
        <CreateTenantModal
          plugins={plugins}
          onClose={() => setIsCreating(false)}
          onCreate={create}
        />
      )}
    </Page.Main>
  );
};

export default TenantsPage;
