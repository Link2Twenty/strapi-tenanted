import { useState } from 'react';

import { Modal, Typography } from '@strapi/design-system';
import { HostnameFields, readHostnames } from './HostnameFields';
import { addPlugins, PluginsField } from './PluginsField';
import { readSettings, SettingsField } from './SettingsField';
import { TenantForm } from './TenantForm';

// Hooks
import { useTenantTranslate } from '../utils/useTenantTranslate';

// Types
import type { Plugin, Tenant, TenantChanges } from '../utils/useTenants';

type EditTenantModalProps = {
  tenant: Tenant;
  /** The ones that can be turned off for a tenant */
  plugins: Plugin[];
  onClose: () => void;
  onSave: (changes: TenantChanges) => Promise<void>;
};

export const EditTenantModal = ({ tenant, plugins, onClose, onSave }: EditTenantModalProps) => {
  const { formatMessage, translate } = useTenantTranslate();

  const [isSaving, setIsSaving] = useState(false);

  const handleSubmit = async (form: FormData) => {
    await onSave({
      ...readHostnames(form),
      ...addPlugins(readSettings(form, translate('form.settings_error')), form, {
        plugins,
        disabled: tenant.disabledPlugins,
      }),
    });
    onClose();
  };

  return (
    // Closing it while it is saving would hide how that went
    <Modal.Root open onOpenChange={(open) => !open && !isSaving && onClose()}>
      {/* A click next to it is easily made, and would throw away what is in it */}
      <Modal.Content onInteractOutside={(event) => event.preventDefault()}>
        <Modal.Header>
          <Modal.Title>{translate('edit.title', { id: tenant.id })}</Modal.Title>
        </Modal.Header>
        <TenantForm
          submitLabel={formatMessage({ id: 'global.save', defaultMessage: 'Save' })}
          isSaving={isSaving}
          onSavingChange={setIsSaving}
          onClose={onClose}
          onSubmit={handleSubmit}
        >
          <Typography>{translate('edit.instruction')}</Typography>
          <HostnameFields {...tenant} />
          <PluginsField plugins={plugins} disabled={tenant.disabledPlugins} />
          <SettingsField hint="form.settings_change_hint" paths={tenant.configPaths} />
        </TenantForm>
      </Modal.Content>
    </Modal.Root>
  );
};
