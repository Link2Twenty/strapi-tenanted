/** Leaves a topic for each run, to show that every tenant gets one, however many servers there are */
export const recordRun = async ({ strapi }, date: Date) => {
  await strapi.documents('api::topic.topic').create({
    data: { name: `${date.toISOString()} ${process.pid}` },
  });
};
