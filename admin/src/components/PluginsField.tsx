import { Checkbox, Flex, Typography } from '@strapi/design-system';

// Hooks
import { useIntl } from 'react-intl';

// Helpers
import en from '../translations/en.json';
import { getTranslation } from '../utils/getTranslation';

// Types
import type { Plugin, TenantChanges } from '../utils/useTenants';

type PluginsFieldProps = {
  /** The ones that can be turned off for a tenant */
  plugins: Plugin[];
  /** The names of those that the tenant has off now */
  disabled?: string[];
};

const LABEL_ID = 'strapi-tenanted-plugins';
const HINT_ID = `${LABEL_ID}-hint`;

const getFieldName = (name: string) => `plugin:${name}`;

/** Adds what was changed in the field below to the settings from the same form */
export const addPlugins = (
  { config }: Pick<TenantChanges, 'config'>,
  form: FormData,
  { plugins, disabled = [] }: PluginsFieldProps
): Pick<TenantChanges, 'config'> => {
  const changes = plugins
    // A checkbox that isn't checked is not in the form
    .map(({ name }) => ({ name, isOn: form.has(getFieldName(name)) }))
    .filter(({ name, isOn }) => isOn === disabled.includes(name))
    .map(({ name, isOn }) => [name, isOn ? null : { enabled: false }]);
  if (changes.length === 0) return { config };
  const typed = config?.plugins as object | undefined;
  return { config: { ...config, plugins: { ...typed, ...Object.fromEntries(changes) } } };
};

export const PluginsField = ({ plugins, disabled = [] }: PluginsFieldProps) => {
  const { formatMessage } = useIntl();
  const translate = (id: keyof typeof en) =>
    formatMessage({ id: getTranslation(id), defaultMessage: en[id] });

  if (plugins.length === 0) return null;
  return (
    <Flex
      role="group"
      aria-labelledby={LABEL_ID}
      aria-describedby={HINT_ID}
      direction="column"
      alignItems="stretch"
      gap={2}
    >
      <Typography id={LABEL_ID} variant="pi" fontWeight="bold">
        {translate('form.plugins')}
      </Typography>
      <Flex gap={4} wrap="wrap">
        {plugins.map(({ name, displayName }) => (
          <Checkbox key={name} name={getFieldName(name)} defaultChecked={!disabled.includes(name)}>
            {displayName}
          </Checkbox>
        ))}
      </Flex>
      <Typography id={HINT_ID} variant="pi" textColor="neutral600">
        {translate('form.plugins_hint')}
      </Typography>
    </Flex>
  );
};
