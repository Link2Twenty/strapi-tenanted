import { createContext, useContext } from 'react';

export type FormError = {
  message: string;
  /** The name of the field that it is about. Without one, it is about the form as a whole */
  field?: string;
};

export const FormErrorContext = createContext<FormError | undefined>(undefined);

/** What is wrong with a field of the form that this is in */
export const useFieldError = (name: string): string | undefined => {
  const error = useContext(FormErrorContext);
  return error?.field === name ? error.message : undefined;
};
