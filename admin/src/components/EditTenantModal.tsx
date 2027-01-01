import { useState } from 'react';

import { Button, Flex, Modal, Typography } from '@strapi/design-system';
import { HostnameFields, readHostnames } from './HostnameFields';
import { addPlugins, PluginsField } from './PluginsField';
import { readSettings, SettingsField } from './SettingsField';

// Hooks
import { useIntl } from 'react-intl';

// Helpers
import en from '../translations/en.json';
import { getTranslation } from '../utils/getTranslation';

// Types
import type { Plugin, Tenant, TenantChanges } from '../utils/useTenants';

type EditTenantModalProps = {
  tenant: Tenant;
  /** The ones that can be turned off for a tenant */
  plugins: Plugin[];
  onClose: () => void;
  onSave: (changes: TenantChanges) => Promise<void>;
};

const FORM_ID = 'strapi-tenanted-edit';

export const EditTenantModal = ({ tenant, plugins, onClose, onSave }: EditTenantModalProps) => {
  const { formatMessage } = useIntl();
  const translate = (id: keyof typeof en, values?: Record<string, string>) =>
    formatMessage({ id: getTranslation(id), defaultMessage: en[id] }, values);

  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string>();

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);

    setIsSaving(true);
    setError(undefined);
    try {
      await onSave({
        ...readHostnames(form),
        ...addPlugins(readSettings(form, translate('form.settings_error')), form, {
          plugins,
          disabled: tenant.disabledPlugins,
        }),
      });
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('error.unknown'));
      setIsSaving(false);
    }
  };

  return (
    <Modal.Root open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <Modal.Header>
          <Modal.Title>{translate('edit.title', { id: tenant.id })}</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <form id={FORM_ID} onSubmit={handleSubmit}>
            <Flex direction="column" alignItems="stretch" gap={4}>
              <Typography>{translate('edit.instruction')}</Typography>
              <HostnameFields {...tenant} />
              <PluginsField plugins={plugins} disabled={tenant.disabledPlugins} />
              <SettingsField hint="form.settings_change_hint" paths={tenant.configPaths} />
              {error && (
                <Typography textColor="danger600" role="alert">
                  {error}
                </Typography>
              )}
            </Flex>
          </form>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="tertiary" onClick={onClose}>
            {formatMessage({ id: 'app.components.Button.cancel', defaultMessage: 'Cancel' })}
          </Button>
          <Button type="submit" form={FORM_ID} loading={isSaving}>
            {formatMessage({ id: 'global.save', defaultMessage: 'Save' })}
          </Button>
        </Modal.Footer>
      </Modal.Content>
    </Modal.Root>
  );
};
