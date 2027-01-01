import { Field, Textarea } from '@strapi/design-system';

// Hooks
import { useIntl } from 'react-intl';

// Helpers
import en from '../translations/en.json';
import { getTranslation } from '../utils/getTranslation';

// Types
import type { TenantChanges } from '../utils/useTenants';

type SettingsFieldProps = {
  hint: keyof typeof en;
  /** The settings that the tenant has now. Their values are never shown, because they can be secret */
  paths?: string[];
};

/**
 * Reads the field below from a form, if something was filled in
 * @throws {Error} with the given message if it isn't a JSON object
 */
export const readSettings = (form: FormData, message: string): Pick<TenantChanges, 'config'> => {
  const text = String(form.get('config') ?? '').trim();
  if (!text) return {};
  try {
    const config: unknown = JSON.parse(text);
    if (typeof config === 'object' && config !== null && !Array.isArray(config)) {
      return { config: config as Record<string, unknown> };
    }
  } catch {
    // The message below says the same
  }
  throw new Error(message);
};

export const SettingsField = ({ hint, paths: all = [] }: SettingsFieldProps) => {
  // Those have checkboxes
  const paths = all.filter((path) => !path.startsWith('plugins.'));
  const { formatMessage } = useIntl();
  const translate = (id: keyof typeof en, values?: Record<string, string>) =>
    formatMessage({ id: getTranslation(id), defaultMessage: en[id] }, values);

  return (
    <Field.Root
      name="config"
      hint={[
        translate(hint),
        paths.length > 0 && translate('form.settings_now', { paths: paths.join(', ') }),
      ]
        .filter(Boolean)
        .join(' ')}
      width="100%"
    >
      <Field.Label>{translate('form.settings')}</Field.Label>
      <Textarea
        name="config"
        rows={4}
        autoComplete="off"
        spellCheck={false}
        placeholder={'{ "admin": { "apiToken": { "salt": "..." } } }'}
      />
      <Field.Hint />
    </Field.Root>
  );
};
