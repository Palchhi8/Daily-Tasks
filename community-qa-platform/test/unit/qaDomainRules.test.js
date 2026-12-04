/**
 * Unit Tests: 3 Business-Rule Edge Cases for Community Q&A Platform
 * Covers Voting Integrity, Accepted Answer Atomicity, and Moderation Guards.
 * Zero network or HTTP I/O — executes directly against domain service.
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createQaService } = require('../../src/services/qaService');

function buildFixtureQuestions() {
  return [
    {
      id: 'q_test_1',
      title: 'How to handle idempotent retries in distributed queues?',
      authorId: 'user_alice',
      moderationStatus: 'ACTIVE',
      moderationReason: null,
      score: 10,
      votes: {},
      acceptedAnswerId: null,
      answers: [
        {
          id: 'ans_bob',
          authorId: 'user_bob',
          body: 'Use an idempotency key persisted atomically in Redis or Postgres.',
          moderationStatus: 'ACTIVE',
          moderationReason: null,
          score: 5,
          votes: {},
          isAccepted: false
        },
        {
          id: 'ans_carol',
          authorId: 'user_carol',
          body: 'Deduplicate consumers using an outbox table with unique constraint.',
          moderationStatus: 'ACTIVE',
          moderationReason: null,
          score: 3,
          votes: {},
          isAccepted: false
        }
      ]
    }
  ];
}

describe('Community Q&A Domain Unit Tests — 3 Business-Rule Edge Cases', () => {
  let qaService;

  beforeEach(() => {
    qaService = createQaService(buildFixtureQuestions());
  });

  // ---------------------------------------------------------------------------
  // EDGE CASE 1: Voting Integrity (Self-vote, Duplicate Toggle & Lock Guard)
  // Prevents karma inflation bugs, double-click score corruption, & post-lock voting.
  // ---------------------------------------------------------------------------
  describe('Edge Case 1: Voting Integrity & Idempotency', () => {
    it('prevents authors from voting on their own answer (SELF_VOTE_FORBIDDEN)', () => {
      assert.throws(
        () => qaService.castVote({ questionId: 'q_test_1', answerId: 'ans_bob', userId: 'user_bob', value: 1 }),
        (err) => err.code === 'SELF_VOTE_FORBIDDEN' && err.statusCode === 403
      );
    });

    it('treats duplicate upvote as idempotent toggle and applies -2 delta when switching +1 to -1', () => {
      // Fresh upvote: 5 -> 6
      const first = qaService.castVote({ questionId: 'q_test_1', answerId: 'ans_bob', userId: 'user_dave', value: 1 });
      assert.equal(first.score, 6);
      assert.equal(first.action, 'CAST');

      // Duplicate upvote click toggles off instead of inflating to 7: 6 -> 5
      const dup = qaService.castVote({ questionId: 'q_test_1', answerId: 'ans_bob', userId: 'user_dave', value: 1 });
      assert.equal(dup.score, 5);
      assert.equal(dup.action, 'REMOVED');

      // Upvote then switch to downvote: 5 -> 6 -> 4 (net -2 delta)
      qaService.castVote({ questionId: 'q_test_1', answerId: 'ans_bob', userId: 'user_dave', value: 1 });
      const switched = qaService.castVote({ questionId: 'q_test_1', answerId: 'ans_bob', userId: 'user_dave', value: -1 });
      assert.equal(switched.score, 4);
      assert.equal(switched.action, 'SWITCHED');
    });

    it('blocks voting once a question is LOCKED by a moderator', () => {
      qaService.moderatePost({
        questionId: 'q_test_1',
        actorRole: 'MODERATOR',
        targetStatus: 'LOCKED',
        reason: 'Off-topic flamewar'
      });

      assert.throws(
        () => qaService.castVote({ questionId: 'q_test_1', answerId: 'ans_bob', userId: 'user_dave', value: 1 }),
        (err) => err.code === 'POST_MODERATED_OR_LOCKED' && err.statusCode === 409
      );
    });
  });

  // ---------------------------------------------------------------------------
  // EDGE CASE 2: Accepted Answer Authorization & Single-Accepted Atomicity
  // Prevents answer hijacking by non-authors & dual accepted-answer split-brain.
  // ---------------------------------------------------------------------------
  describe('Edge Case 2: Accepted Answer Ownership & Atomicity', () => {
    it('rejects acceptance attempts by anyone other than the question author', () => {
      assert.throws(
        () => qaService.acceptAnswer({ questionId: 'q_test_1', answerId: 'ans_bob', actingUserId: 'user_bob' }),
        (err) => err.code === 'ONLY_QUESTION_AUTHOR_CAN_ACCEPT' && err.statusCode === 403
      );
    });

    it('rejects accepting an answer hidden by moderation', () => {
      qaService.moderatePost({
        questionId: 'q_test_1',
        answerId: 'ans_bob',
        actorRole: 'MODERATOR',
        targetStatus: 'HIDDEN',
        reason: 'Contains leaked credentials'
      });

      assert.throws(
        () => qaService.acceptAnswer({ questionId: 'q_test_1', answerId: 'ans_bob', actingUserId: 'user_alice' }),
        (err) => err.code === 'CANNOT_ACCEPT_MODERATED_ANSWER' && err.statusCode === 409
      );
    });

    it('atomically unmarks prior accepted answer when author accepts a better answer', () => {
      const firstAccept = qaService.acceptAnswer({
        questionId: 'q_test_1',
        answerId: 'ans_bob',
        actingUserId: 'user_alice'
      });
      assert.equal(firstAccept.acceptedAnswerId, 'ans_bob');
      assert.equal(firstAccept.acceptedCount, 1);

      const secondAccept = qaService.acceptAnswer({
        questionId: 'q_test_1',
        answerId: 'ans_carol',
        actingUserId: 'user_alice'
      });
      assert.equal(secondAccept.acceptedAnswerId, 'ans_carol');
      assert.equal(secondAccept.previousAcceptedAnswerId, 'ans_bob');
      assert.equal(secondAccept.acceptedCount, 1, 'Exactly 1 answer must remain accepted');

      const snapshot = qaService.getQuestion('q_test_1');
      assert.equal(snapshot.answers.find((a) => a.id === 'ans_bob').isAccepted, false);
      assert.equal(snapshot.answers.find((a) => a.id === 'ans_carol').isAccepted, true);
    });
  });

  // ---------------------------------------------------------------------------
  // EDGE CASE 3: Moderation Privilege Escalation & Terminal Removal Guard
  // Prevents regular users from locking/unhiding posts & keeps removed posts closed.
  // ---------------------------------------------------------------------------
  describe('Edge Case 3: Moderation Role Enforcement & Terminal State Guard', () => {
    it('denies regular MEMBER accounts from performing moderation actions', () => {
      assert.throws(
        () =>
          qaService.moderatePost({
            questionId: 'q_test_1',
            actorRole: 'MEMBER',
            targetStatus: 'HIDDEN',
            reason: 'Trying to hide rival answer'
          }),
        (err) => err.code === 'MODERATION_FORBIDDEN' && err.statusCode === 403
      );
    });

    it('prevents restoring a permanently REMOVED post back to ACTIVE', () => {
      qaService.moderatePost({
        questionId: 'q_test_1',
        answerId: 'ans_bob',
        actorRole: 'ADMIN',
        targetStatus: 'REMOVED',
        reason: 'Severe spam violation'
      });

      assert.throws(
        () =>
          qaService.moderatePost({
            questionId: 'q_test_1',
            answerId: 'ans_bob',
            actorRole: 'MODERATOR',
            targetStatus: 'ACTIVE',
            reason: 'Accidental restore'
          }),
        (err) => err.code === 'CANNOT_RESTORE_REMOVED_POST' && err.statusCode === 409
      );
    });

    it('automatically revokes accepted status if an accepted answer is subsequently HIDDEN', () => {
      qaService.acceptAnswer({ questionId: 'q_test_1', answerId: 'ans_bob', actingUserId: 'user_alice' });
      qaService.moderatePost({
        questionId: 'q_test_1',
        answerId: 'ans_bob',
        actorRole: 'MODERATOR',
        targetStatus: 'HIDDEN',
        reason: 'Flagged for plagiarism'
      });

      const updated = qaService.getQuestion('q_test_1');
      assert.equal(updated.acceptedAnswerId, null);
      assert.equal(updated.answers.find((a) => a.id === 'ans_bob').isAccepted, false);
    });
  });
});
