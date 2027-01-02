import { useEffect, useRef, useState } from 'react';

import { Box, Button, Flex, Modal, Typography } from '@strapi/design-system';
import { isFetchError } from '@strapi/strapi/admin';

// Hooks
import { FormErrorContext } from '../utils/useFieldError';
import { useTenantTranslate } from '../utils/useTenantTranslate';

// Types
import type { FormError } from '../utils/useFieldError';

type TenantFormProps = {
  children: React.ReactNode;
  submitLabel: string;
  onClose: () => void;
  /** If this fails, the form stays open and shows why */
  onSubmit: (form: FormData) => Promise<void>;
};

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
export const TenantForm = ({ children, submitLabel, onClose, onSubmit }: TenantFormProps) => {
  const { formatMessage, translate } = useTenantTranslate();

  const ref = useRef<HTMLFormElement>(null);
  const [isSaving, setIsSaving] = useState(false);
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

    setIsSaving(true);
    setError(undefined);
    try {
      await onSubmit(new FormData(event.currentTarget));
    } catch (reason) {
      const field = findField(reason);
      setError({
        message: reason instanceof Error ? reason.message : translate('error.unknown'),
        field: field && findInput(field) ? field : undefined,
      });
    } finally {
      setIsSaving(false);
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
        <Button variant="tertiary" onClick={onClose}>
          {formatMessage({ id: 'app.components.Button.cancel', defaultMessage: 'Cancel' })}
        </Button>
        <Button type="submit" loading={isSaving}>
          {submitLabel}
        </Button>
      </Modal.Footer>
    </form>
  );
};
