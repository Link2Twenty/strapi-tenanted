/** Remembers what it read, like the services of some plugins do. For the tests */
export const createMemo = ({ strapi }) => {
  const { defaultFrom } = strapi.config.get('plugin::email.settings');
  let title: string | undefined;

  return {
    getSender: () => defaultFrom,
    async getFirstTitle() {
      title ??= (await strapi.documents('api::course.course').findFirst({ sort: 'id' })).title;
      return title;
    },
  };
};
