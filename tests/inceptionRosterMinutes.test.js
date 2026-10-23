const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ATTENDANCE_STATUSES,
  buildDefaultRollCall,
  validateRollCallInput,
  summarizeRollCall,
  validateMinutesInput,
} = require('../src/services/inceptionRosterMinutes');

test('buildDefaultRollCall seeds Study Leaders and Co-Researchers across multiple projects when rollCall is empty', () => {
  const meeting = {
    projects: [
      {
        leadInvestigator: 'Dr. Al-Rashid Jamiri',
        studyLeaderCollege: 'College of Science and Mathematics',
        projectTitle: 'Smart IoT Seaweed Farming',
      },
      {
        leadInvestigator: 'Dr. Evelyn Tan-Reyes',
        studyLeaderCollege: 'College of Nursing',
        projectTitle: 'AI-Assisted Pediatric TB Screening',
      },
    ],
    coResearchers: [{ id: 'cr-1', name: 'Prof. Maria Theresa Santos', college: 'CSM' }],
  };

  const roster = buildDefaultRollCall(meeting);
  assert.equal(roster.length, 3);
  assert.equal(roster[0].name, 'Dr. Al-Rashid Jamiri');
  assert.equal(roster[0].role, 'Study Leader — Smart IoT Seaweed Farming');
  assert.equal(roster[0].status, 'pending');
  assert.equal(roster[1].name, 'Dr. Evelyn Tan-Reyes');
  assert.equal(roster[1].role, 'Study Leader — AI-Assisted Pediatric TB Screening');
  assert.equal(roster[2].name, 'Prof. Maria Theresa Santos');
});

test('buildDefaultRollCall deduplicates attendees who belong to multiple projects in a joint meeting', () => {
  const jointMeeting = {
    meetingTime: '09:30',
    projects: [
      {
        leadInvestigator: 'James Wong',
        studyLeaderCollege: 'College of Agriculture',
        projectTitle: 'Community Water Quality Study',
      },
      {
        leadInvestigator: 'James Wong',
        studyLeaderCollege: 'College of Agriculture',
        projectTitle: 'Smart Flood Monitoring for Zamboanga City',
      },
      {
        leadInvestigator: 'Andre Cuyugan',
        studyLeaderCollege: 'College of Nursing',
        projectTitle: 'Low-cost Water Quality Sensors',
      },
    ],
  };

  const roster = buildDefaultRollCall(jointMeeting);
  assert.equal(roster.length, 2);
  assert.equal(roster[0].name, 'James Wong');
  assert.equal(roster[0].role, 'Study Leader (2 Projects)');
  assert.equal(roster[0].affiliation, 'College of Agriculture');
  assert.equal(roster[1].name, 'Andre Cuyugan');
  assert.equal(roster[1].role, 'Study Leader — Low-cost Water Quality Sensors');
  assert.equal(roster[1].affiliation, 'College of Nursing');
});

test('validateRollCallInput only records timeIn for Present attendees and deduplicates duplicate names', () => {
  const input = [
    { id: 'rc-1', name: 'James Wong', role: 'Study Leader', status: 'present', timeIn: '09:30' },
    { id: 'rc-2', name: 'James Wong', role: 'Study Leader', status: 'present', timeIn: '09:30' },
    { id: 'rc-3', name: 'Andre Cuyugan', role: 'Study Leader', status: 'excused', timeIn: '09:30', remarks: 'Official travel' },
    { id: 'rc-4', name: 'Prof. Santos', role: 'Co-Researcher', status: 'absent', timeIn: '09:30' },
  ];
  const result = validateRollCallInput(input);
  assert.equal(result.ok, true);
  assert.equal(result.rollCall.length, 3);
  assert.equal(result.rollCall[0].timeIn, '09:30');
  assert.equal(result.rollCall[1].timeIn, '');
  assert.equal(result.rollCall[2].timeIn, '');
});

test('validateRollCallInput validates entries and summarizeRollCall tallies attendance statuses', () => {
  const emptyCheck = validateRollCallInput([]);
  assert.equal(emptyCheck.ok, false);

  const badCheck = validateRollCallInput([
    { id: '1', name: '', role: 'Study Leader', status: 'invalid_status' },
  ]);
  assert.equal(badCheck.ok, false);
  assert.equal(badCheck.errors.length, 2);

  const validInput = [
    { id: 'rc-1', name: 'Dr. Al-Rashid Jamiri', role: 'Study Leader', affiliation: 'CSM', status: 'present', timeIn: '09:25', remarks: 'On time' },
    { id: 'rc-2', name: 'RPDU Unit Head', role: 'RPDU Coordinator', affiliation: 'RPDU', status: 'present', timeIn: '09:20' },
    { id: 'rc-3', name: 'College Dean', role: 'Dean', affiliation: 'CSM', status: 'excused', remarks: 'Represented by RC' },
    { id: 'rc-4', name: 'REO Officer', role: 'REO', affiliation: 'RDEC', status: 'absent' },
  ];

  const goodCheck = validateRollCallInput(validInput);
  assert.equal(goodCheck.ok, true);
  assert.equal(goodCheck.rollCall.length, 4);

  const summary = summarizeRollCall(goodCheck.rollCall);
  assert.deepEqual(summary, {
    total: 4,
    present: 2,
    excused: 1,
    absent: 1,
    pending: 0,
    allLogged: true,
  });
});

test('validateMinutesInput enforces file extension, size limit, and non-empty requirement', () => {
  const emptyResult = validateMinutesInput({ file: null, minutesPdf: null, existingMinutesPdf: null, resolutionsSummary: '' });
  assert.equal(emptyResult.ok, false);

  const badExtResult = validateMinutesInput({
    file: { originalname: 'minutes.exe', mimetype: 'application/octet-stream', size: 1024 },
    resolutionsSummary: 'Approved milestone schedule',
  });
  assert.equal(badExtResult.ok, false);
  assert.match(badExtResult.errors[0], /Only PDF/);

  const oversizedResult = validateMinutesInput({
    file: { originalname: 'minutes.pdf', mimetype: 'application/pdf', size: 20 * 1024 * 1024 },
    resolutionsSummary: 'Approved milestone schedule',
  });
  assert.equal(oversizedResult.ok, false);
  assert.match(oversizedResult.errors[0], /15 MB/);

  const validWithFile = validateMinutesInput({
    file: { originalname: 'Inception_Minutes_2026.pdf', mimetype: 'application/pdf', size: 420000 },
    resolutionsSummary: '1. Tranche release confirmed.\n2. Quarterly progress report due on Q2.',
    notes: 'All proponents signed attendance sheet.',
  });
  assert.equal(validWithFile.ok, true);
  assert.equal(validWithFile.errors.length, 0);
  assert.deepEqual(ATTENDANCE_STATUSES, ['present', 'absent', 'excused', 'pending']);
});
