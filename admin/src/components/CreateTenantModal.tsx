import { useState } from 'react';

import { Box, Button, Field, Flex, Modal, TextInput, Typography } from '@strapi/design-system';
import { HostnameFields, readHostnames } from './HostnameFields';
import { NewPasswordField } from './NewPasswordField';
import { addPlugins, PluginsField } from './PluginsField';
import { readSettings, SettingsField } from './SettingsField';
import { TextField } from './TextField';

// Hooks
import { useIntl } from 'react-intl';

// Helpers
import en from '../translations/en.json';
import { getTranslation } from '../utils/getTranslation';

// Types
import type { NewTenant, Plugin } from '../utils/useTenants';

type CreateTenantModalProps = {
  /** The ones that can be turned off for a tenant */
  plugins: Plugin[];
  onClose: () => void;
  /** Resolves to the registration link, if the first admin user still has to choose a password */
  onCreate: (tenant: NewTenant) => Promise<string | undefined>;
};

const FORM_ID = 'strapi-tenanted-create';

export const CreateTenantModal = ({ plugins, onClose, onCreate }: CreateTenantModalProps) => {
  const { formatMessage } = useIntl();
  const translate = (id: keyof typeof en) =>
    formatMessage({ id: getTranslation(id), defaultMessage: en[id] });

  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [registrationUrl, setRegistrationUrl] = useState<string>();

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const read = (name: string) => String(form.get(name) ?? '').trim();

    setIsSaving(true);
    setError(undefined);
    // Not trimmed, because it can start or end with a space
    const password = String(form.get('password') ?? '');
    try {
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
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('error.unknown'));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Modal.Root open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <Modal.Header>
          <Modal.Title>{translate(registrationUrl ? 'created.title' : 'page.create')}</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          {registrationUrl ? (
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
          ) : (
            <form id={FORM_ID} onSubmit={handleSubmit}>
              <Flex direction="column" alignItems="stretch" gap={4}>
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
                {error && (
                  <Typography textColor="danger600" role="alert">
                    {error}
                  </Typography>
                )}
              </Flex>
            </form>
          )}
        </Modal.Body>
        <Modal.Footer>
          {registrationUrl ? (
            <Button onClick={onClose}>{translate('general.close')}</Button>
          ) : (
            <>
              <Button variant="tertiary" onClick={onClose}>
                {formatMessage({ id: 'app.components.Button.cancel', defaultMessage: 'Cancel' })}
              </Button>
              <Button type="submit" form={FORM_ID} loading={isSaving}>
                {translate('page.create')}
              </Button>
            </>
          )}
        </Modal.Footer>
      </Modal.Content>
    </Modal.Root>
  );
};
