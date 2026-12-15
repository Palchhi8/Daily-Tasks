const AppError = require('../errors/AppError');

const MODERATION_STATES = ['ACTIVE', 'LOCKED', 'HIDDEN', 'REMOVED'];
const PRIVILEGED_ROLES = ['MODERATOR', 'ADMIN'];

/**
 * Creates an isolated Community Q&A service backed by an in-memory store
 * (injectable/resettable for deterministic unit and integration testing).
 */
function createQaService(initialQuestions = []) {
  const questions = new Map();

  function seed(items) {
    questions.clear();
    for (const q of items) {
      questions.set(q.id, structuredClone(q));
    }
  }

  if (initialQuestions.length > 0) {
    seed(initialQuestions);
  }

  function getQuestionOrThrow(questionId) {
    const q = questions.get(questionId);
    if (!q) {
      throw AppError.notFound(`Question '${questionId}' was not found.`, 'QUESTION_NOT_FOUND');
    }
    return q;
  }

  function getAnswerOrThrow(question, answerId) {
    const ans = question.answers.find((a) => a.id === answerId);
    if (!ans) {
      throw AppError.notFound(`Answer '${answerId}' was not found on question '${question.id}'.`, 'ANSWER_NOT_FOUND');
    }
    return ans;
  }

  /**
   * Business Rule 1: Voting Integrity
   * - Disallows self-voting on own question or answer.
   * - Blocks voting on LOCKED, HIDDEN, or REMOVED threads/answers.
   * - Ensures duplicate clicks toggle off instead of inflating scores.
   * - Ensures switching direction (+1 -> -1) applies exact net delta.
   */
  function castVote({ questionId, answerId = null, userId, value }) {
    if (value !== 1 && value !== -1) {
      throw AppError.badRequest('Vote value must be 1 (upvote) or -1 (downvote).', 'INVALID_VOTE_VALUE');
    }

    const question = getQuestionOrThrow(questionId);
    if (question.moderationStatus !== 'ACTIVE') {
      throw AppError.conflict(
        `Cannot vote on question '${questionId}' while moderation status is '${question.moderationStatus}'.`,
        'POST_MODERATED_OR_LOCKED'
      );
    }

    const target = answerId ? getAnswerOrThrow(question, answerId) : question;

    if (answerId && target.moderationStatus !== 'ACTIVE') {
      throw AppError.conflict(
        `Cannot vote on answer '${answerId}' while moderation status is '${target.moderationStatus}'.`,
        'POST_MODERATED_OR_LOCKED'
      );
    }

    if (target.authorId === userId) {
      throw AppError.forbidden('Authors cannot vote on their own posts.', 'SELF_VOTE_FORBIDDEN');
    }

    const votes = target.votes; // { [userId]: 1 | -1 }
    const existingVote = votes[userId] || 0;

    let action;
    if (existingVote === value) {
      // Idempotent toggle: clicking the same vote again removes it
      delete votes[userId];
      target.score -= value;
      action = 'REMOVED';
    } else {
      // Switch direction (-1 -> +1 => delta +2) or fresh vote (0 -> +1 => delta +1)
      const delta = value - existingVote;
      votes[userId] = value;
      target.score += delta;
      action = existingVote === 0 ? 'CAST' : 'SWITCHED';
    }

    return {
      questionId: question.id,
      answerId: answerId || null,
      score: target.score,
      userVote: votes[userId] || 0,
      action
    };
  }

  /**
   * Business Rule 2: Accepted Answers
   * - Only the original question author can accept an answer.
   * - Cannot accept answers on LOCKED, HIDDEN, or REMOVED questions.
   * - Cannot accept a HIDDEN or REMOVED answer.
   * - Accepting a new answer atomically unmarks any previously accepted answer.
   */
  function acceptAnswer({ questionId, answerId, actingUserId }) {
    const question = getQuestionOrThrow(questionId);

    if (question.authorId !== actingUserId) {
      throw AppError.forbidden(
        'Only the question author can mark an answer as accepted.',
        'ONLY_QUESTION_AUTHOR_CAN_ACCEPT'
      );
    }

    if (question.moderationStatus !== 'ACTIVE') {
      throw AppError.conflict(
        `Cannot accept an answer while question status is '${question.moderationStatus}'.`,
        'QUESTION_NOT_ACTIVE'
      );
    }

    const targetAnswer = getAnswerOrThrow(question, answerId);
    if (targetAnswer.moderationStatus !== 'ACTIVE') {
      throw AppError.conflict(
        `Cannot accept answer '${answerId}' because its status is '${targetAnswer.moderationStatus}'.`,
        'CANNOT_ACCEPT_MODERATED_ANSWER'
      );
    }

    // Atomically clear prior accepted answer(s) so only ONE answer can be accepted
    let previousAcceptedAnswerId = null;
    for (const ans of question.answers) {
      if (ans.isAccepted && ans.id !== answerId) {
        previousAcceptedAnswerId = ans.id;
      }
      ans.isAccepted = ans.id === answerId;
    }

    question.acceptedAnswerId = answerId;

    return {
      questionId: question.id,
      acceptedAnswerId: answerId,
      previousAcceptedAnswerId,
      acceptedCount: question.answers.filter((a) => a.isAccepted).length
    };
  }

  /**
   * Business Rule 3: Moderation Lifecycle
   * - Only MODERATOR or ADMIN roles can change moderation status.
   * - REMOVED is a terminal moderation state (cannot be restored to ACTIVE directly).
   * - Hiding an accepted answer automatically clears the question's accepted flag.
   */
  function moderatePost({ questionId, answerId = null, actorRole, targetStatus, reason }) {
    if (!PRIVILEGED_ROLES.includes(actorRole)) {
      throw AppError.forbidden(
        `Role '${actorRole || 'MEMBER'}' lacks moderation privileges.`,
        'MODERATION_FORBIDDEN'
      );
    }

    if (!MODERATION_STATES.includes(targetStatus)) {
      throw AppError.badRequest(
        `Invalid moderation status '${targetStatus}'.`,
        'INVALID_MODERATION_STATE'
      );
    }

    const question = getQuestionOrThrow(questionId);
    const target = answerId ? getAnswerOrThrow(question, answerId) : question;

    if (target.moderationStatus === 'REMOVED' && targetStatus !== 'REMOVED') {
      throw AppError.conflict(
        'Post has been permanently REMOVED for policy violation and cannot be reopened.',
        'CANNOT_RESTORE_REMOVED_POST'
      );
    }

    const previousStatus = target.moderationStatus;
    target.moderationStatus = targetStatus;
    target.moderationReason = reason || null;

    // If an accepted answer is hidden or removed, revoke its accepted status
    if (answerId && target.isAccepted && (targetStatus === 'HIDDEN' || targetStatus === 'REMOVED')) {
      target.isAccepted = false;
      if (question.acceptedAnswerId === answerId) {
        question.acceptedAnswerId = null;
      }
    }

    return {
      questionId: question.id,
      answerId: answerId || null,
      previousStatus,
      moderationStatus: target.moderationStatus,
      moderationReason: target.moderationReason
    };
  }

  function getQuestion(questionId) {
    return structuredClone(getQuestionOrThrow(questionId));
  }

  function listQuestions() {
    return Array.from(questions.values()).map((q) => structuredClone(q));
  }

  /**
   * Pre-check before accepting upload stream:
   * - Question (and optional answer) must exist and be ACTIVE (blocks LOCKED/HIDDEN/REMOVED).
   * - Only the post author or MODERATOR/ADMIN can attach files to that post.
   */
  function assertCanAttachFile({ questionId, answerId = null, actingUserId, actingRole = 'MEMBER' }) {
    const question = getQuestionOrThrow(questionId);
    if (question.moderationStatus !== 'ACTIVE') {
      throw AppError.conflict(
        `Cannot attach files while question '${questionId}' status is '${question.moderationStatus}'.`,
        'POST_MODERATED_OR_LOCKED'
      );
    }

    const target = answerId ? getAnswerOrThrow(question, answerId) : question;
    if (answerId && target.moderationStatus !== 'ACTIVE') {
      throw AppError.conflict(
        `Cannot attach files while answer '${answerId}' status is '${target.moderationStatus}'.`,
        'POST_MODERATED_OR_LOCKED'
      );
    }

    const isPrivileged = PRIVILEGED_ROLES.includes(actingRole);
    if (!isPrivileged && target.authorId !== actingUserId) {
      throw AppError.forbidden(
        'Only the question/answer author or a moderator can attach files to this post.',
        'ATTACHMENT_FORBIDDEN'
      );
    }

    return { question, target };
  }

  function attachFileMetadata({ questionId, answerId = null, uploaderId, metadata }) {
    const question = getQuestionOrThrow(questionId);
    if (answerId) getAnswerOrThrow(question, answerId);

    if (!Array.isArray(question.attachments)) {
      question.attachments = [];
    }

    const record = {
      ...metadata,
      questionId,
      answerId: answerId || null,
      uploaderId
    };
    question.attachments.push(record);
    return structuredClone(record);
  }

  /**
   * Access check on file download:
   * - If parent question or parent answer is HIDDEN/REMOVED, regular users are blocked (403).
   * - Only MODERATOR or ADMIN can inspect attachments on moderated content.
   */
  function authorizeAttachmentDownload({ questionId, attachmentId, actingRole = 'MEMBER' }) {
    const question = getQuestionOrThrow(questionId);
    const attachment = (question.attachments || []).find((a) => a.attachmentId === attachmentId);
    if (!attachment) {
      throw AppError.notFound(`Attachment '${attachmentId}' was not found on question '${questionId}'.`, 'ATTACHMENT_NOT_FOUND');
    }

    const isPrivileged = PRIVILEGED_ROLES.includes(actingRole);
    const questionModerated = question.moderationStatus === 'HIDDEN' || question.moderationStatus === 'REMOVED';
    let answerModerated = false;

    if (attachment.answerId) {
      const parentAns = getAnswerOrThrow(question, attachment.answerId);
      answerModerated = parentAns.moderationStatus === 'HIDDEN' || parentAns.moderationStatus === 'REMOVED';
    }

    if ((questionModerated || answerModerated) && !isPrivileged) {
      throw AppError.forbidden(
        'Attachment is restricted because the associated post was hidden or removed by moderation.',
        'ATTACHMENT_MODERATED'
      );
    }

    return structuredClone(attachment);
  }

  return {
    seed,
    getQuestion,
    listQuestions,
    castVote,
    acceptAnswer,
    moderatePost,
    assertCanAttachFile,
    attachFileMetadata,
    authorizeAttachmentDownload
  };
}

module.exports = {
  createQaService,
  MODERATION_STATES,
  PRIVILEGED_ROLES
};
