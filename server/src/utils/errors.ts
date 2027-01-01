/** Something used the database without saying which tenant it was for */
export class TenantRequiredError extends Error {
  constructor() {
    super(
      'Refused to use the database outside a tenant. Wrap the call in ' +
        `strapi.service('plugin::strapi-tenanted.tenancy').run(tenantId, callback), or runForEach(callback). ` +
        'For a command, set STRAPI_TENANT to a tenant id or to "control".'
    );
    this.name = 'TenantRequiredError';
  }
}

/** Something carried on after the request or job that it belongs to was over */
export class TenantEndedError extends Error {
  /** @param plugin - whose code it was, if that is known */
  constructor(tenantId?: string, plugin?: string) {
    super(
      `Refused to use ${tenantId ? `the tenant "${tenantId}"` : 'the control database'}, because the ` +
        'request or job that this code started in is over, so it could be working for another tenant by ' +
        'now. Wait for the work to finish, or wrap each piece of it in ' +
        `strapi.service('plugin::strapi-tenanted.tenancy').bind(callback) when it is asked for. ` +
        (plugin
          ? `This was the plugin "${plugin}". If it only works for that tenant then, and not through a ` +
            `queue for everyone, allow it with backgroundWork: { 'plugin::${plugin}': true } in the ` +
            'config of strapi-tenanted.'
          : `If a plugin does this, "backgroundWork" in the config of strapi-tenanted can allow it.`)
    );
    this.name = 'TenantEndedError';
  }
}

/** The tenant's database can't be used with the running version of the app */
export class TenantNotReadyError extends Error {
  reason: string;

  constructor(tenantId: string, reason: string) {
    super(`Tenant "${tenantId}" is not ready: ${reason}`);
    this.name = 'TenantNotReadyError';
    this.reason = reason;
  }
}

/** The caller asked for something that can't be done. The message is safe to send to them */
export class RequestError extends Error {
  status: 400 | 404 | 409;

  constructor(status: RequestError['status'], message: string) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
  }
}
