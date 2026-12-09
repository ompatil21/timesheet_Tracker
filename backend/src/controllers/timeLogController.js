const TimeLog = require('../models/TimeLog');
const { createTimeLogForUser, updateTimeLogForUser } = require('../services/timeLogService');

// @desc    Get timelogs
// @route   GET /api/timelogs
// @access  Private
const getTimeLogs = async (req, res) => {
  const timeLogs = await TimeLog.find({ user: req.user.id })
    .populate('client', ['name', 'ordinaryRate', 'casualLoading', 'saturdayRate', 'sundayRate', 'holidayRate'])
    .sort({ date: -1 });
  res.status(200).json(timeLogs);
};

// @desc    Create timelog
// @route   POST /api/timelogs
// @access  Private
const createTimeLog = async (req, res) => {
  try {
    const timeLog = await createTimeLogForUser(req.user.id, req.body);
    res.status(201).json(timeLog);
  } catch (err) {
    if (err.status) res.status(err.status);
    throw err;
  }
};

// @desc    Update timelog
// @route   PUT /api/timelogs/:id
// @access  Private
const updateTimeLog = async (req, res) => {
  try {
    const updatedLog = await updateTimeLogForUser(req.user.id, req.params.id, req.body);
    res.status(200).json(updatedLog);
  } catch (err) {
    if (err.status) res.status(err.status);
    throw err;
  }
};

// @desc    Delete timelog
// @route   DELETE /api/timelogs/:id
// @access  Private
const deleteTimeLog = async (req, res) => {
  const timeLog = await TimeLog.findById(req.params.id);

  if (!timeLog) {
    res.status(404);
    throw new Error('Timesheet entry not found');
  }

  if (timeLog.user.toString() !== req.user.id) {
    res.status(401);
    throw new Error('User not authorized');
  }

  await timeLog.deleteOne();

  res.status(200).json({ id: req.params.id });
};

module.exports = {
  getTimeLogs,
  createTimeLog,
  updateTimeLog,
  deleteTimeLog,
};
