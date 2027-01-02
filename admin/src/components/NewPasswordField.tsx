import { useState } from 'react';

import { Field, TextInput } from '@strapi/design-system';
import { Eye, EyeStriked } from '@strapi/icons';

// Hooks
import { useFieldError } from '../utils/useFieldError';
import { useTenantTranslate } from '../utils/useTenantTranslate';

/**
 * Optional field for the password of someone else's new account. Submits its value as `password`. It
 * can be made visible, because whoever fills it in has to pass it on.
 */
export const NewPasswordField = () => {
  const { translate } = useTenantTranslate();
  const error = useFieldError('password');

  const [isVisible, setIsVisible] = useState(false);

  return (
    <Field.Root name="password" hint={translate('form.password_hint')} error={error} width="100%">
      <Field.Label>{translate('form.password')}</Field.Label>
      <TextInput
        name="password"
        type={isVisible ? 'text' : 'password'}
        autoComplete="new-password"
        endAction={
          <Field.Action
            label={translate(isVisible ? 'form.password_hide' : 'form.password_show')}
            onClick={() => setIsVisible((previous) => !previous)}
          >
            {isVisible ? <Eye fill="neutral500" /> : <EyeStriked fill="neutral500" />}
          </Field.Action>
        }
      />
      <Field.Hint />
      <Field.Error />
    </Field.Root>
  );
};
