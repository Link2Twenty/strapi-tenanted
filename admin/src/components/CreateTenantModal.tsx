import { useState } from 'react';

import { Box, Button, Field, Flex, Modal, TextInput, Typography } from '@strapi/design-system';
import { HostnameFields, readHostnames } from './HostnameFields';
import { NewPasswordField } from './NewPasswordField';
import { addPlugins, PluginsField } from './PluginsField';
import { readSettings, SettingsField } from './SettingsField';
import { TenantForm } from './TenantForm';
import { TextField } from './TextField';

// Hooks
import { useTenantTranslate } from '../utils/useTenantTranslate';

// Types
import type { NewTenant, Plugin } from '../utils/useTenants';

type CreateTenantModalProps = {
  /** The ones that can be turned off for a tenant */
  plugins: Plugin[];
  onClose: () => void;
  /** Resolves to the registration link, if the first admin user still has to choose a password */
  onCreate: (tenant: NewTenant) => Promise<string | undefined>;
};

export const CreateTenantModal = ({ plugins, onClose, onCreate }: CreateTenantModalProps) => {
  const { translate } = useTenantTranslate();

  const [registrationUrl, setRegistrationUrl] = useState<string>();

  const handleSubmit = async (form: FormData) => {
    const read = (name: string) => String(form.get(name) ?? '').trim();
    // Not trimmed, because it can start or end with a space
    const password = String(form.get('password') ?? '');

    const url = await onCreate({
      id: read('id'),
      ...readHostnames(form),
      ...addPlugins(readSettings(form, translate('form.settings_error')), form, { plugins }),
      admin: {
        email: read('email'),
        firstname: read('firstname'),
        lastname: read('lastname'),
        ...(password && { password }),
      },
    });
    if (!url) return onClose();
    setRegistrationUrl(url);
  };

  return (
    <Modal.Root open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <Modal.Header>
          <Modal.Title>{translate(registrationUrl ? 'created.title' : 'page.create')}</Modal.Title>
        </Modal.Header>
        {registrationUrl ? (
          <>
            <Modal.Body>
              <Flex direction="column" alignItems="stretch" gap={4}>
                <Typography>{translate('created.instruction')}</Typography>
                <Field.Root name="registrationUrl">
                  <Field.Label>{translate('created.link')}</Field.Label>
                  <TextInput
                    value={registrationUrl}
                    readOnly
                    onFocus={(event: React.FocusEvent<HTMLInputElement>) => event.target.select()}
                  />
                </Field.Root>
              </Flex>
            </Modal.Body>
            <Modal.Footer>
              <Button onClick={onClose}>{translate('general.close')}</Button>
            </Modal.Footer>
          </>
        ) : (
          <TenantForm
            submitLabel={translate('page.create')}
            onClose={onClose}
            onSubmit={handleSubmit}
          >
            <TextField name="id" label="form.id" hint="form.id_hint" />
            <HostnameFields />
            <PluginsField plugins={plugins} />
            <SettingsField hint="form.settings_hint" />
            <Box paddingTop={2}>
              <Typography variant="delta" tag="h2">
                {translate('form.admin')}
              </Typography>
              <Typography textColor="neutral600">{translate('form.admin_hint')}</Typography>
            </Box>
            <Flex gap={4} alignItems="flex-start">
              <TextField name="firstname" label="form.firstname" />
              <TextField name="lastname" label="form.lastname" />
            </Flex>
            <TextField name="email" label="form.email" type="email" />
            <NewPasswordField />
          </TenantForm>
        )}
      </Modal.Content>
    </Modal.Root>
  );
};
