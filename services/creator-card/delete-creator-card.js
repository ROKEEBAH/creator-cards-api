const validator = require('@app-core/validator');
const { throwAppError } = require('@app-core/errors');
const { appLogger } = require('@app-core/logger');
const CreatorCard = require('@app/repository/creator-card');
const { CreatorCardMessages } = require('@app/messages');
const { serializeCard } = require('./create-creator-card');

const spec = `root {
  slug string<trim>
  creator_reference string<trim|length:20>
}`;

const parsedSpec = validator.parse(spec);

async function deleteCreatorCard(serviceData, _options = {}) {
  let response;

  const data = validator.validate(serviceData, parsedSpec);

  try {
    // findOne with paranoid: true filters out already-deleted records
    const card = await CreatorCard.findOne({ query: { slug: data.slug } });

    if (!card) {
      throwAppError(CreatorCardMessages.CARD_NOT_FOUND, 'NF01');
    }

    // Soft-delete: sets deleted = Date.now() via paranoid deleteOne
    await CreatorCard.deleteOne({ query: { _id: card._id } });
    const deletedCard = { ...card, deleted: Date.now() };

    response = serializeCard(deletedCard, true);
  } catch (error) {
    appLogger.errorX(error, 'delete-creator-card-error');
    throw error;
  }

  return response;
}

module.exports = deleteCreatorCard;
