import { Field, Textarea } from '@strapi/design-system';
import { FieldError } from './TenantForm';

// Hooks
import { useFieldError } from '../utils/useFieldError';
import { useTenantTranslate } from '../utils/useTenantTranslate';

// Types
import type { TenantChanges } from '../utils/useTenants';
import type { TenantKeys } from '../utils/useTenantTranslate';

type SettingsFieldProps = {
  hint: TenantKeys;
  /** The settings that the tenant has now. Their values are never shown, because they can be secret */
  paths?: string[];
};

/**
 * Reads the field below from a form, if something was filled in
 * @throws {FieldError} with the given message if it isn't a JSON object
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
  throw new FieldError('config', message);
};

export const SettingsField = ({ hint, paths: all = [] }: SettingsFieldProps) => {
  // Those have checkboxes
  const paths = all.filter((path) => !path.startsWith('plugins.'));
  const { translate } = useTenantTranslate();
  const error = useFieldError('config');

  return (
    <Field.Root
      name="config"
      hint={[
        translate(hint),
        paths.length > 0 && translate('form.settings_now', { paths: paths.join(', ') }),
      ]
        .filter(Boolean)
        .join(' ')}
      error={error}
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
      <Field.Error />
    </Field.Root>
  );
};
