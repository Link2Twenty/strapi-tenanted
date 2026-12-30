import databases from './databases';
import health from './health';
import jobs from './jobs';
import lifecycle from './lifecycle';
import overrides from './overrides';
import provisioner from './provisioner';
import registry from './registry';
import root from './root';
import storage from './storage';
import tenancy from './tenancy';

const services = {
  databases,
  health,
  jobs,
  lifecycle,
  overrides,
  provisioner,
  registry,
  root,
  storage,
  tenancy,
};

export type Services = {
  [Name in keyof typeof services]: ReturnType<(typeof services)[Name]>;
};

export default services;
