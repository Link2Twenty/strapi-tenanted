import { useEffect, useRef, useState } from 'react';

import { Box, Button, Flex, Modal, Typography } from '@strapi/design-system';
import { isFetchError } from '@strapi/strapi/admin';

import { getErrorMessage } from '../utils/getErrorMessage';

// Hooks
import { FormErrorContext } from '../utils/useFieldError';
import { useTenantTranslate } from '../utils/useTenantTranslate';

// Types
import type { FormError } from '../utils/useFieldError';

type TenantFormProps = {
  children: React.ReactNode;
  submitLabel: string;
  /** The dialog needs to know this as well, because it can't be closed in the meantime */
  isSaving: boolean;
  onSavingChange: (isSaving: boolean) => void;
  onClose: () => void;
  /** If this fails, the form stays open and shows why */
  onSubmit: (form: FormData) => Promise<void>;
};

// The dialog can't be closed while it is saving, and a server that hangs would keep it open forever
const MAX_WAIT_MS = 30_000;

/** Something that is wrong with one field, which was found before anything was sent */
export class FieldError extends Error {
  field: string;

  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

const findField = (reason: unknown): string | undefined => {
  if (reason instanceof FieldError) return reason.field;
  if (!isFetchError(reason)) return undefined;
  const { field } = (reason.response?.data?.error?.details ?? {}) as { field?: unknown };
  // The API has those of the first admin user in an object of their own
  return typeof field === 'string' ? field.replace('admin.', '') : undefined;
};

/** The content of a dialog that creates or changes a tenant, with errors where they can be seen */
export const TenantForm = ({
  children,
  submitLabel,
  isSaving,
  onSavingChange,
  onClose,
  onSubmit,
}: TenantFormProps) => {
  const { formatMessage, translate } = useTenantTranslate();

  const ref = useRef<HTMLFormElement>(null);
  const [error, setError] = useState<FormError>();

  const findInput = (name: string) => ref.current?.elements.namedItem(name) as HTMLElement | null;

  // When the message is there, so that screen readers read it along with the field
  useEffect(() => {
    if (!error?.field) return;
    const input = findInput(error.field);
    input?.focus({ preventScroll: true });
    input?.scrollIntoView({ block: 'center' });
  }, [error]);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    let timer: number | undefined;
    const tooLong = new Promise<never>((_resolve, reject) => {
      timer = window.setTimeout(reject, MAX_WAIT_MS);
    });
    onSavingChange(true);
    setError(undefined);
    try {
      await Promise.race([onSubmit(new FormData(event.currentTarget)), tooLong]);
    } catch (reason) {
      const field = findField(reason);
      setError({
        message:
          reason instanceof FieldError
            ? reason.message
            : (getErrorMessage(reason) ?? translate('form.error')),
        field: field && findInput(field) ? field : undefined,
      });
    } finally {
      window.clearTimeout(timer);
      onSavingChange(false);
    }
  };

  return (
    <form ref={ref} onSubmit={handleSubmit}>
      <Modal.Body>
        <Flex direction="column" alignItems="stretch" gap={4}>
          <FormErrorContext.Provider value={error}>{children}</FormErrorContext.Provider>
        </Flex>
      </Modal.Body>
      {error && !error.field && (
        // Outside the part that scrolls
        <Box paddingLeft={7} paddingRight={7} paddingTop={4} paddingBottom={4}>
          <Typography textColor="danger600" role="alert">
            {error.message}
          </Typography>
        </Box>
      )}
      <Modal.Footer>
        <Button variant="tertiary" disabled={isSaving} onClick={onClose}>
          {formatMessage({ id: 'app.components.Button.cancel', defaultMessage: 'Cancel' })}
        </Button>
        <Button type="submit" loading={isSaving}>
          {submitLabel}
        </Button>
      </Modal.Footer>
    </form>
  );
};
