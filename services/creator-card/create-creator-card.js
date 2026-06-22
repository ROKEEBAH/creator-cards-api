const validator = require('@app-core/validator');
const { throwAppError, ERROR_CODE } = require('@app-core/errors');
const { appLogger } = require('@app-core/logger');
const { ulid, randomBytes } = require('@app-core/randomness');
const CreatorCard = require('@app/repository/creator-card');
const { CreatorCardMessages } = require('@app/messages');

// VSL spec — handles field-level type, required, length, and enum validation
const spec = `root {
  title string<trim|lengthBetween:3,100>
  description? string<trim|maxLength:500>
  slug? string<trim|lengthBetween:5,50>
  creator_reference string<trim|length:20>
  links[]? {
    title string<trim|lengthBetween:1,100>
    url string<trim|maxLength:200>
  }
  service_rates? {
    currency string(NGN|USD|GBP|GHS)
    rates[] {
      name string<trim|lengthBetween:3,100>
      description? string<trim|maxLength:250>
      amount number<min:1>
    }
  }
  status string(draft|published)
  access_type? string(public|private)
  access_code? string<trim>
}`;

const parsedSpec = validator.parse(spec);

/**
 * Serialize a MongoDB creator card document into the API response shape.
 * - Maps _id -> id
 * - Returns deleted as null when 0
 * - Omits access_code (only included for create/delete responses, handled by caller)
 */
function serializeCard(doc, includeAccessCode = false) {
  const card = {
    id: doc._id,
    title: doc.title,
    description: doc.description != null ? doc.description : null,
    slug: doc.slug,
    creator_reference: doc.creator_reference,
    links: doc.links || [],
    service_rates: doc.service_rates != null ? doc.service_rates : null,
    status: doc.status,
    access_type: doc.access_type,
    created: doc.created,
    updated: doc.updated,
    deleted: doc.deleted === 0 ? null : doc.deleted,
  };

  if (includeAccessCode) {
    // access_code sits between access_type and created per the spec field order
    // We rebuild the object with the correct order
    return {
      id: card.id,
      title: card.title,
      description: card.description,
      slug: card.slug,
      creator_reference: card.creator_reference,
      links: card.links,
      service_rates: card.service_rates,
      status: card.status,
      access_type: card.access_type,
      access_code: doc.access_code || null,
      created: card.created,
      updated: card.updated,
      deleted: card.deleted,
    };
  }

  return card;
}

/**
 * Generate a slug from a title.
 * - Lowercase, replace spaces with hyphens, strip invalid chars.
 * - If result < 5 chars, append a random 6-char alphanumeric suffix.
 */
function generateSlugFromTitle(title) {
  const lowered = title.toLowerCase();
  const hyphenated = lowered.split(' ').join('-');

  let result = '';
  const allowed = 'abcdefghijklmnopqrstuvwxyz0123456789-_';
  for (let i = 0; i < hyphenated.length; i++) {
    if (allowed.indexOf(hyphenated[i]) !== -1) {
      result += hyphenated[i];
    }
  }

  if (result.length < 5) {
    result = `${result}-${randomBytes(6)}`;
  }

  return result;
}

/**
 * Generate a random 6-character alphanumeric suffix for slugs.
 * Uses randomBytes(6) which returns 6 hex chars (0-9, a-f).
 */
function generateSlugSuffix() {
  return randomBytes(6);
}

async function createCreatorCard(serviceData, _options = {}) {
  let response;

  const data = validator.validate(serviceData, parsedSpec);

  try {
    // --- Business rule: access_code conditional validation ---
    const accessType = data.access_type || 'public';

    if (accessType === 'private' && !data.access_code) {
      throwAppError(CreatorCardMessages.ACCESS_CODE_REQUIRED, 'AC01');
    }

    if (accessType !== 'private' && data.access_code) {
      throwAppError(CreatorCardMessages.ACCESS_CODE_NOT_ALLOWED, 'AC05');
    }

    if (data.access_code) {
      // Must be exactly 6 alphanumeric characters
      if (data.access_code.length !== 6) {
        throwAppError(CreatorCardMessages.ACCESS_CODE_REQUIRED, 'AC01');
      }
      const alphanumeric = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      for (let i = 0; i < data.access_code.length; i++) {
        if (alphanumeric.indexOf(data.access_code[i]) === -1) {
          throwAppError(CreatorCardMessages.ACCESS_CODE_REQUIRED, 'AC01');
        }
      }
    }

    // --- Slug handling ---
    let slug;

    if (data.slug) {
      // Client provided a slug — check uniqueness, do NOT auto-modify
      const existing = await CreatorCard.findOne({ query: { slug: data.slug } });
      if (existing) {
        throwAppError(CreatorCardMessages.SLUG_TAKEN, 'SL02');
      }
      slug = data.slug;
    } else {
      // Auto-generate from title
      let candidate = generateSlugFromTitle(data.title);
      const existingCandidate = await CreatorCard.findOne({ query: { slug: candidate } });
      if (existingCandidate) {
        // Already taken — append a random 6-char suffix
        candidate = `${candidate}-${generateSlugSuffix()}`;
      }
      slug = candidate;
    }

    // --- Validate links URLs start with http:// or https:// ---
    if (data.links && data.links.length > 0) {
      for (let i = 0; i < data.links.length; i++) {
        const link = data.links[i];
        if (!link.url.startsWith('http://') && !link.url.startsWith('https://')) {
          throwAppError('Each link URL must start with http:// or https://', ERROR_CODE.INVLDDATA);
        }
      }
    }

    // --- Validate service_rates non-empty rates array ---
    if (data.service_rates) {
      if (!data.service_rates.rates || data.service_rates.rates.length === 0) {
        throwAppError('service_rates.rates must be a non-empty array', ERROR_CODE.INVLDDATA);
      }
    }

    // --- Validate service_rates.rates amounts are integers (no decimals) ---
    if (data.service_rates && data.service_rates.rates) {
      for (let i = 0; i < data.service_rates.rates.length; i++) {
        const rate = data.service_rates.rates[i];
        if (!Number.isInteger(rate.amount)) {
          throwAppError(
            'Rate amount must be a positive integer (no decimals)',
            ERROR_CODE.INVLDDATA
          );
        }
      }
    }

    const now = Date.now();
    const id = ulid();

    const cardData = {
      _id: id,
      title: data.title,
      description: data.description || null,
      slug,
      creator_reference: data.creator_reference,
      links: data.links || [],
      service_rates: data.service_rates || null,
      status: data.status,
      access_type: accessType,
      access_code: data.access_code || null,
      created: now,
      updated: now,
      deleted: 0,
    };

    const created = await CreatorCard.create(cardData);

    response = serializeCard(created, true);
  } catch (error) {
    appLogger.errorX(error, 'create-creator-card-error');
    throw error;
  }

  return response;
}

module.exports = createCreatorCard;
module.exports.serializeCard = serializeCard;
