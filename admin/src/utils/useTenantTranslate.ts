// Hooks
import { useIntl } from 'react-intl';

// Helpers
import en from '../translations/en.json';
import { getTranslation } from './getTranslation';

// Types
export type TenantKeys = keyof typeof en;

export const useTenantTranslate = () => {
  const { formatMessage, ...rest } = useIntl();

  return {
    translate: (id: TenantKeys, values?: Record<string, string | number>) =>
      formatMessage({ id: getTranslation(id), defaultMessage: en[id] }, values),
    formatMessage,
    ...rest,
  };
};
