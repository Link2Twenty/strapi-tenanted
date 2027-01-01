import { Field, TextInput } from '@strapi/design-system';

// Hooks
import { useTenantTranslate } from '../utils/useTenantTranslate';

// Types
import type { TenantKeys } from '../utils/useTenantTranslate';

type TextFieldProps = {
  name: string;
  label: TenantKeys;
  hint?: TenantKeys;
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
  const { translate } = useTenantTranslate();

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
