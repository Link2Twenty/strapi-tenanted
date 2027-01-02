import { useState } from 'react';

import {
  Alert,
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
import { styled } from 'styled-components';

import { CreateTenantModal } from '../components/CreateTenantModal';
import { EditTenantModal } from '../components/EditTenantModal';
import { ALL_PERMISSIONS } from '../permissions';
import { getErrorMessage } from '../utils/getErrorMessage';
import { useTenants } from '../utils/useTenants';
import { useTenantTranslate } from '../utils/useTenantTranslate';

// Types
import type { ButtonProps } from '@strapi/design-system';
import type { Tenant } from '../utils/useTenants';
import type { TenantKeys } from '../utils/useTenantTranslate';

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
  failed: undefined,
  paused: { action: 'resume', permission: 'canPause' },
  deleted: { action: 'restore', permission: 'canDelete' },
  purging: undefined,
} as const satisfies Record<Tenant['status'], object | undefined>;

const RETRY = { action: 'retry', permission: 'canCreate' } as const;

/** While a tenant is in one of these, it can be edited and deleted */
const SETTLED: Tenant['status'][] = ['ready', 'paused', 'failed'];

/** Setting it up failed or was interrupted, or it runs but couldn't be updated after a change */
const canRetry = ({ status, error, isInterrupted, isUpdating }: Tenant) =>
  isInterrupted || (SETTLED.includes(status) && error !== null && !isUpdating);

const COLUMNS = ['table.id', 'table.hostnames', 'table.status', 'table.actions'] as const;

/**
 * On a narrow screen, what there is about a tenant goes below each other. The table would otherwise scroll
 * sideways, with the status and the buttons out of view.
 */
const TenantTable = styled(Table)`
  // Enough for all buttons next to each other. Otherwise the room that is left goes to the columns with text
  th:last-child,
  td:last-child {
    width: 32rem;
  }

  @media (max-width: 767px) {
    &,
    tbody,
    tr,
    td {
      display: block;
    }

    thead {
      display: none;
    }

    tr {
      padding-block: ${({ theme }) => theme.spaces[4]};
    }

    && td {
      width: auto;
      padding: ${({ theme }) => theme.spaces[1]} 0;
    }
  }
`;

// Table cells don't wrap by themselves, so a long text would push the buttons out of view
const WrappingText = styled(Box)`
  max-width: 36rem;
  white-space: normal;
  overflow-wrap: anywhere;
`;

// On a tablet, there is just enough room for all columns. Two buttons fit next to each other then
const TEXT_WIDTH = '15rem';
const ACTIONS_WIDTH = '17rem';

const TenantsPage = () => {
  const { formatDate, formatMessage, translate } = useTenantTranslate();
  const { toggleNotification } = useNotification();
  const { allowedActions } = useRBAC(ALL_PERMISSIONS);
  const { list, problems, plugins, hasFailed, isOutdated, create, update, change, remove, open } =
    useTenants();
  const [isCreating, setIsCreating] = useState(false);
  const [editing, setEditing] = useState<Tenant>();
  const [deleting, setDeleting] = useState<Tenant>();
  const [busyId, setBusyId] = useState<string>();

  const perform = async (id: string, action: () => Promise<void>) => {
    setBusyId(id);
    try {
      await action();
    } catch (error) {
      toggleNotification({
        type: 'danger',
        message: getErrorMessage(error) ?? translate('error.unknown'),
      });
    } finally {
      setBusyId(undefined);
    }
  };

  if (hasFailed && !list) return <Page.Error />;
  if (!list) return <Page.Loading />;
  const { tenants, keepDeletedForDays } = list;

  const renderActions = (tenant: Tenant) => {
    const { id, status } = tenant;
    const changes = [canRetry(tenant) ? RETRY : undefined, CHANGES[status]];

    const renderButton = (
      label: TenantKeys,
      variant: ButtonProps['variant'],
      onClick: () => void
    ) => (
      <Button
        key={label}
        variant={variant}
        size="S"
        disabled={busyId === id}
        // Every row has the same buttons, so a screen reader has to say whose this one is
        aria-label={`${translate(label)} ${id}`}
        onClick={onClick}
      >
        {translate(label)}
      </Button>
    );

    return (
      <Flex gap={2} wrap="wrap" minWidth={ACTIONS_WIDTH}>
        {status === 'ready' &&
          allowedActions.canOpen &&
          renderButton('action.open', 'secondary', () =>
            perform(id, async () => window.location.assign(await open(id)))
          )}
        {SETTLED.includes(status) &&
          allowedActions.canUpdate &&
          renderButton('action.edit', 'tertiary', () => setEditing(tenant))}
        {changes.map(
          (next) =>
            next &&
            allowedActions[next.permission] &&
            renderButton(`action.${next.action}`, 'tertiary', () =>
              perform(id, () => change(id, next.action))
            )
        )}
        {SETTLED.includes(status) &&
          allowedActions.canDelete &&
          renderButton('action.delete', 'danger-light', () => setDeleting(tenant))}
      </Flex>
    );
  };

  const renderStatus = ({ id, status, error, isInterrupted, isUpdating, purgeAt }: Tenant) => {
    // With an error, it runs. Only its last change wasn't finished
    const isBroken = status === 'ready' && id in problems && error === null;
    // The others can have a problem that is over by now
    const reason = isUpdating
      ? undefined
      : (error ?? ((isBroken || isInterrupted) && problems[id]));
    const label = isInterrupted ? 'interrupted' : isBroken ? 'broken' : status;

    return (
      <Flex direction="column" alignItems="flex-start" gap={1}>
        <Status variant={isBroken || isInterrupted ? 'danger' : STATUS_VARIANTS[status]} size="S">
          <Typography variant="omega" fontWeight="semiBold">
            {translate(`status.${label}`)}
          </Typography>
        </Status>
        {status === 'deleted' && purgeAt && (
          <WrappingText minWidth={TEXT_WIDTH}>
            <Typography variant="pi" textColor="neutral600">
              {translate('status.purge_at', { date: formatDate(purgeAt, { dateStyle: 'long' }) })}
            </Typography>
          </WrappingText>
        )}
        {isUpdating && (
          <Typography variant="pi" textColor="neutral600">
            {translate('status.updating')}
          </Typography>
        )}
        {reason && (
          <WrappingText minWidth={TEXT_WIDTH}>
            <Typography variant="pi" textColor="danger600">
              {reason}
            </Typography>
          </WrappingText>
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
        {isOutdated && (
          <Box paddingBottom={4}>
            <Alert variant="warning">{translate('page.outdated')}</Alert>
          </Box>
        )}
        {tenants.length === 0 ? (
          <EmptyStateLayout content={translate('page.empty')} />
        ) : (
          <TenantTable colCount={COLUMNS.length} rowCount={tenants.length + 1}>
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
                // Some browsers don't see a row in it any more when it isn't shown as one
                <Tr key={tenant.id} role="row">
                  <Td>
                    <WrappingText minWidth="7rem">
                      <Typography fontWeight="semiBold">{tenant.id}</Typography>
                    </WrappingText>
                  </Td>
                  <Td>
                    <WrappingText minWidth={TEXT_WIDTH}>
                      <Typography>{tenant.hostname}</Typography>
                      {tenant.associatedHostnames.length > 0 && (
                        <Typography tag="p" variant="pi" textColor="neutral600">
                          {tenant.associatedHostnames.join(', ')}
                        </Typography>
                      )}
                    </WrappingText>
                  </Td>
                  <Td>{renderStatus(tenant)}</Td>
                  <Td>{renderActions(tenant)}</Td>
                </Tr>
              ))}
            </Tbody>
          </TenantTable>
        )}
      </Layouts.Content>
      <Dialog.Root
        open={deleting !== undefined}
        onOpenChange={(isOpen) => !isOpen && setDeleting(undefined)}
      >
        <Dialog.Content>
          <Dialog.Header>{translate('delete.title', { id: deleting?.id ?? '' })}</Dialog.Header>
          <Dialog.Body icon={<Trash fill="danger600" />}>
            {translate(deleting?.isUnused ? 'delete.body_unused' : 'delete.body', {
              days: keepDeletedForDays,
            })}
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
