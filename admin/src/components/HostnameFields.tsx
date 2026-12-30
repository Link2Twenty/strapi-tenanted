import { TextField } from './TextField';

// Types
import type { Hostnames } from '../utils/useTenants';

/** Reads the fields below from a form */
export const readHostnames = (form: FormData): Hostnames => ({
  hostname: String(form.get('hostname') ?? '').trim(),
  associatedHostnames: String(form.get('associatedHostnames') ?? '')
    .split(/[\s,]+/)
    .filter(Boolean),
});

export const HostnameFields = ({ hostname, associatedHostnames = [] }: Partial<Hostnames>) => (
  <>
    <TextField
      name="hostname"
      label="form.hostname"
      hint="form.hostname_hint"
      defaultValue={hostname}
    />
    <TextField
      name="associatedHostnames"
      label="form.associated"
      hint="form.associated_hint"
      defaultValue={associatedHostnames.join(', ')}
      required={false}
    />
  </>
);
