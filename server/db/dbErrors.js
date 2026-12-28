// Recognises database connectivity errors without importing the driver.
export const isDatabaseError = error => /^(Mongo|MongooseServerSelectionError)/.test(error?.name || '') || /ECONNREFUSED|ENOTFOUND|topology/i.test(error?.message || '')
