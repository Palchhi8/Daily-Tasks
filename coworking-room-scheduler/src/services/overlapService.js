const Booking = require('../models/Booking');
const { observability } = require('./observabilityService');

/**
 * Checks for overlapping room bookings using interval collision detection:
 * (Existing.startTime < Requested.endTime) AND (Existing.endTime > Requested.startTime)
 *
 * @param {string} roomId - Room identifier to check
 * @param {Date} startTime - Requested booking start
 * @param {Date} endTime - Requested booking end
 * @param {string} [excludeBookingId=null] - Optional booking ID to exclude (when rescheduling)
 * @param {string|null} [correlationId=null] - Distributed request correlation identifier
 * @returns {Promise<{ hasConflict: boolean, conflicts: Array, overlapLatencyMs: number }>}
 */
async function checkRoomOverlap(
  roomId,
  startTime,
  endTime,
  excludeBookingId = null,
  correlationId = null
) {
  const startedAt = process.hrtime.bigint();
  const query = {
    roomId,
    status: 'CONFIRMED',
    startTime: { $lt: endTime },
    endTime: { $gt: startTime }
  };

  if (excludeBookingId) {
    query.bookingId = { $ne: excludeBookingId };
  }

  const conflictingBookings = await Booking.find(query).lean();
  const overlapLatencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  const hasConflict = conflictingBookings.length > 0;

  observability.recordOverlapCheck({
    roomId,
    durationMs: overlapLatencyMs,
    hasConflict,
    conflictCount: conflictingBookings.length,
    correlationId
  });

  return {
    hasConflict,
    overlapLatencyMs: Number(overlapLatencyMs.toFixed(2)),
    conflicts: conflictingBookings.map((c) => ({
      bookingId: c.bookingId,
      userEmail: c.userEmail,
      startTime: c.startTime.toISOString(),
      endTime: c.endTime.toISOString(),
      purpose: c.purpose
    }))
  };
}

module.exports = {
  checkRoomOverlap
};
