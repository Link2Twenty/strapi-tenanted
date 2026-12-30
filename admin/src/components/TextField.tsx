import { Field, TextInput } from '@strapi/design-system';

// Hooks
import { useIntl } from 'react-intl';

// Helpers
import en from '../translations/en.json';
import { getTranslation } from '../utils/getTranslation';

type TextFieldProps = {
  name: string;
  label: keyof typeof en;
  hint?: keyof typeof en;
  type?: string;
  defaultValue?: string;
  required?: boolean;
};

export const TextField = ({
  name,
  label,
  hint,
  type = 'text',
  defaultValue,
  required = true,
}: TextFieldProps) => {
  const { formatMessage } = useIntl();
  const translate = (id: keyof typeof en) =>
    formatMessage({ id: getTranslation(id), defaultMessage: en[id] });

  return (
    <Field.Root name={name} hint={hint && translate(hint)} required={required} width="100%">
      <Field.Label>{translate(label)}</Field.Label>
      <TextInput
        name={name}
        type={type}
        defaultValue={defaultValue}
        autoComplete="off"
        required={required}
      />
      <Field.Hint />
    </Field.Root>
  );
};
