import { useRef } from 'react';

import { Button, Field, Flex, Modal, TextInput, Typography } from '@strapi/design-system';
import { useClipboard, useNotification } from '@strapi/strapi/admin';

// Hooks
import { useTenantTranslate } from '../utils/useTenantTranslate';

type RegistrationLinkProps = {
  url: string;
  onClose: () => void;
};

/** The content of a dialog with the link that lets the first admin user choose a password */
export const RegistrationLink = ({ url, onClose }: RegistrationLinkProps) => {
  const { formatMessage, translate } = useTenantTranslate();
  const { copy } = useClipboard();
  const { toggleNotification } = useNotification();

  const ref = useRef<HTMLInputElement>(null);

  const handleCopy = async () => {
    if (await copy(url)) {
      toggleNotification({
        type: 'info',
        message: formatMessage({
          id: 'notification.link-copied',
          defaultMessage: 'Link copied into the clipboard',
        }),
      });
      return;
    }
    // Browsers only allow it with HTTPS, or on this machine
    ref.current?.select();
    toggleNotification({ type: 'warning', message: translate('created.copy_failed') });
  };

  return (
    <>
      <Modal.Body>
        <Flex direction="column" alignItems="stretch" gap={4}>
          <Typography>{translate('created.instruction')}</Typography>
          <Field.Root name="registrationUrl">
            <Field.Label>{translate('created.link')}</Field.Label>
            <TextInput
              ref={ref}
              value={url}
              readOnly
              onFocus={(event: React.FocusEvent<HTMLInputElement>) => event.target.select()}
            />
          </Field.Root>
        </Flex>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="tertiary" onClick={onClose}>
          {translate('general.close')}
        </Button>
        <Button onClick={handleCopy}>{translate('created.copy')}</Button>
      </Modal.Footer>
    </>
  );
};
