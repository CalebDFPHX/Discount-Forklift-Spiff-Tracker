import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Attachment } from '../src/lib/repository.js';

process.env.NODE_ENV = 'test';
process.env.AUTH_SECRET = 'unit-test-only-photo-secret';
process.env.DATABASE_URL = '';
delete process.env.BLOB_READ_WRITE_TOKEN;

const { Repository, memoryStore } = await import('../src/lib/repository.js');
const { createSessionToken } = await import('../src/lib/sessionAuth.js');
const { deleteBlobPhoto } = await import('../src/lib/blob.js');
const { getRepsForBranch, retainRepForBranch } = await import('../src/lib/branchAssignments.js');
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const { PhotoPreviewModal } = await import('../src/components/PhotoPreviewModal.js');
const {
  addPhoto,
  canAddPhoto,
  getPhotoCountError,
  getSubmissionPhotos,
  MAX_SUBMISSION_LIFTS,
  MAX_SUBMISSION_PHOTOS,
  removePhoto,
} = await import('../src/lib/photoAttachments.js');
const { default: app } = await import('../src/server/app.js');
const { removeLiftDraft } = await import('../src/components/RepSubmissionForm.js');

const testRepId = 'photo_test_rep';
const testSpiffId = 'photo_test_spiff';
const testApproverId = 'photo_test_approver';
const testBranchId = 'br_photo_test';
const testSubmissionIds = new Set<string>();
const testAttachmentIds = new Set<string>();
const testStorageKeys = new Set<string>();
let originalDispatchJob: typeof Repository.dispatchJob;
let attachmentSequence = 0;

const jpegBytes = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

function resetFixtures() {
  const now = new Date().toISOString();
  memoryStore.reps = memoryStore.reps.filter((rep) => rep.id !== testRepId);
  memoryStore.branches = memoryStore.branches.filter((branch) => branch.id !== testBranchId);
  memoryStore.reps.push({
    id: testRepId,
    name: 'Photo Test Rep',
    email: 'photo-rep@example.test',
    branch: 'Photo Test Branch',
    isActive: true,
    displayOrder: 999,
    createdAt: now,
    updatedAt: now,
  });
  memoryStore.branches = memoryStore.branches.filter((branch) => branch.id !== testBranchId);
  memoryStore.branches.push({
    id: testBranchId,
    name: 'Photo Test Branch',
    isActive: true,
    displayOrder: 999,
    createdAt: now,
    updatedAt: now,
  });
  memoryStore.spiffs = memoryStore.spiffs.filter((spiff) => spiff.id !== testSpiffId);
  memoryStore.spiffs.push({
    id: testSpiffId,
    name: 'Photo Test Spiff',
    description: 'Test-only spiff',
    eligibilityRequirements: 'Test-only requirements',
    amountCents: 10001,
    isMultiLift: false,
    isActive: true,
    displayOrder: 999,
    createdAt: now,
    updatedAt: now,
  });
  memoryStore.contacts = memoryStore.contacts.filter((contact) => contact.id !== testApproverId);
  memoryStore.contacts.push({
    id: testApproverId,
    name: 'Photo Test Approver',
    email: 'photo-approver@example.test',
    role: 'Approving Manager',
    branch: 'Photo Test Branch',
    isDefaultAccounting: false,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  originalDispatchJob = Repository.dispatchJob;
  Repository.dispatchJob = async (jobId) => {
    const job = memoryStore.emailJobs.find((candidate) => candidate.id === jobId);
    if (!job) throw new Error('Expected a test-only notification job.');
    return job;
  };
  attachmentSequence = 0;
}

async function uploadTestPhoto(baseUrl: string): Promise<string> {
  attachmentSequence += 1;
  const response = await fetch(`${baseUrl}/api/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-upload-token': 'test-only-upload-token',
    },
    body: JSON.stringify({
      filename: `photo-${attachmentSequence}.jpg`,
      contentType: 'image/jpeg',
      fileBase64: jpegBytes.toString('base64'),
      uploadToken: 'test-only-upload-token',
    }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  testAttachmentIds.add(body.attachmentId);
  const attachment = await Repository.getAttachment(body.attachmentId);
  assert.ok(attachment);
  testStorageKeys.add(attachment.storageKey);
  return body.attachmentId;
}

async function createPendingTestPhoto(): Promise<string> {
  attachmentSequence += 1;
  const id = `multi_lift_photo_${Date.now()}_${attachmentSequence}`;
  await Repository.createAttachment({
    id,
    originalFilename: `multi-lift-${attachmentSequence}.jpg`,
    contentType: 'image/jpeg',
    fileSizeBytes: jpegBytes.length,
    storageKey: `isolated-test/${id}`,
  });
  testAttachmentIds.add(id);
  return id;
}

function submissionInput(attachmentIds: string[]) {
  return {
    repId: testRepId,
    branchId: testBranchId,
    spiffId: testSpiffId,
    liftName: 'Unit Test Lift',
    serialSuffix: 'XY99',
    saleDate: '2026-10-23',
    pandadocsSigned: true,
    attachmentIds,
    idempotencyKey: `photo-test-${Date.now()}-${Math.random()}`,
    appUrl: 'https://photo-test.example',
  };
}

async function withServer<T>(callback: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

beforeEach(resetFixtures);

afterEach(async () => {
  Repository.dispatchJob = originalDispatchJob;
  memoryStore.reps = memoryStore.reps.filter((rep) => rep.id !== testRepId);
  memoryStore.spiffs = memoryStore.spiffs.filter((spiff) => spiff.id !== testSpiffId);
  memoryStore.contacts = memoryStore.contacts.filter((contact) => contact.id !== testApproverId);
  memoryStore.attachments = memoryStore.attachments.filter((attachment) => !testAttachmentIds.has(attachment.id));
  memoryStore.submissions = memoryStore.submissions.filter((submission) => !testSubmissionIds.has(submission.id));
  memoryStore.emailJobs = memoryStore.emailJobs.filter((job) => !testSubmissionIds.has(job.submissionId));
  await Promise.all([...testStorageKeys].map((storageKey) => deleteBlobPhoto(storageKey)));
  testAttachmentIds.clear();
  testSubmissionIds.clear();
  testStorageKeys.clear();
});

describe('photo attachment limits and form state', () => {
  it('removes only the selected additional lift draft', () => {
    const lifts = [{ id: 'lift-1' }, { id: 'lift-2' }, { id: 'lift-3' }];
    assert.deepEqual(removeLiftDraft(lifts, 'lift-2'), [lifts[0], lifts[2]]);
    assert.equal(MAX_SUBMISSION_LIFTS, 10);
  });

  it('filters active reps by the selected active branch and clears an ineligible rep on branch change', () => {
    const testRep = memoryStore.reps.find((rep) => rep.id === testRepId)!;
    const otherRep = {
      ...testRep,
      id: 'photo_test_other_branch_rep',
      branch: 'Tucson Branch',
    };
    const inactiveRep = { ...testRep, id: 'photo_test_inactive_rep', isActive: false };
    const branches = memoryStore.branches;
    assert.deepEqual(
      getRepsForBranch([testRep, otherRep, inactiveRep], branches, testBranchId).map((rep) => rep.id),
      [testRepId]
    );
    assert.equal(retainRepForBranch(testRepId, testBranchId, [testRep], branches), testRepId);
    assert.equal(retainRepForBranch(testRepId, 'br_tucson', [testRep], branches), '');
  });

  it('requires at least one photo, allows five, and blocks a sixth addition', () => {
    assert.match(getPhotoCountError(0) || '', /attach a sale photo/i);
    assert.equal(getPhotoCountError(1), null);
    assert.equal(getPhotoCountError(5), null);
    assert.match(getPhotoCountError(6) || '', /maximum of 5/i);

    let photos: Array<{ key: string }> = [];
    for (let index = 0; index < 6; index += 1) {
      photos = addPhoto(photos, { key: `photo-${index}` });
    }
    assert.equal(photos.length, MAX_SUBMISSION_PHOTOS);
    assert.equal(canAddPhoto(photos.length), false);
    photos = removePhoto(photos, 'photo-2');
    assert.equal(photos.some((photo) => photo.key === 'photo-2'), false);
    assert.equal(canAddPhoto(photos.length), true);
  });

  it('uses the legacy single attachment when a submission has no attachment list', () => {
    const legacyAttachment: Attachment = {
      id: 'legacy-photo-id',
      submissionId: 'SPF-LEGACY',
      storageKey: 'legacy-photo-storage',
      originalFilename: 'legacy-sale.jpg',
      contentType: 'image/jpeg',
      fileSizeBytes: jpegBytes.length,
      uploadStatus: 'linked',
      uploadedAt: new Date().toISOString(),
    };
    assert.deepEqual(getSubmissionPhotos({ attachment: legacyAttachment }), [legacyAttachment]);
    assert.deepEqual(getSubmissionPhotos({ attachments: [legacyAttachment], attachment: null }), [legacyAttachment]);

    const markup = renderToStaticMarkup(createElement(PhotoPreviewModal, {
      isOpen: true,
      onClose: () => {},
      attachment: legacyAttachment,
      requestId: 'SPF-LEGACY',
      adminUser: 'admin@example.test',
    }));
    assert.match(markup, /Sale Photos \(1\)/);
    assert.match(markup, /\/api\/admin\/attachments\/legacy-photo-id\/view/);
    assert.match(markup, /legacy-sale\.jpg/);
  });
});

describe('multi-lift spiff program configuration', () => {
  it('defaults new programs to single-lift and allows administrators to toggle the setting', async () => {
    const spiff = await Repository.createSpiff({
      name: `Multi Lift Program Test ${Date.now()}`,
      description: 'Isolated test program',
      eligibilityRequirements: 'Test only',
      amountCents: 5000,
    });
    try {
      assert.equal(spiff.isMultiLift, false);
      assert.equal((await Repository.updateSpiff(spiff.id, { isMultiLift: true })).isMultiLift, true);
      assert.equal((await Repository.updateSpiff(spiff.id, { isMultiLift: false })).isMultiLift, false);
      await assert.rejects(
        Repository.updateSpiff(spiff.id, { isMultiLift: 'true' as unknown as boolean }),
        /must be a boolean/i
      );
    } finally {
      memoryStore.spiffs = memoryStore.spiffs.filter((entry) => entry.id !== spiff.id);
    }
  });
});

describe('photo submission and reviewer access', () => {
  it('rejects a submission when the rep is assigned to a different branch', async () => {
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...submissionInput(['not-uploaded-test-photo']),
          branchId: 'br_tucson',
        }),
      });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /not assigned to the selected branch/i);
    });
  });

  it('rejects no-photo submissions and submits one selected photo', async () => {
    await assert.rejects(
      Repository.createSubmission(submissionInput([])),
      /attach a sale photo/i
    );
    await withServer(async (baseUrl) => {
      const noPhotoResponse = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(submissionInput([])),
      });
      assert.equal(noPhotoResponse.status, 400);
      assert.match((await noPhotoResponse.json()).error, /attach a sale photo/i);

      const attachmentId = await uploadTestPhoto(baseUrl);
      const response = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(submissionInput([attachmentId])),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.submission.branchId, testBranchId);
      assert.equal(body.submission.snapshotBranchName, 'Photo Test Branch');
      assert.equal(body.submission.pandadocsSigned, true);
      assert.equal(body.submission.attachments.length, 1);
      assert.equal(body.submission.attachment.id, attachmentId);
      assert.equal(body.submission.attachments[0].submissionId, body.submission.id);
      testSubmissionIds.add(body.submission.id);
    });
  });

  it('rejects missing or unchecked Pandadocs confirmation and saves the checked confirmation', async () => {
    await withServer(async (baseUrl) => {
      const attachmentId = await uploadTestPhoto(baseUrl);
      const missingPayload = submissionInput([attachmentId]);
      Reflect.deleteProperty(missingPayload, 'pandadocsSigned');

      for (const payload of [missingPayload, { ...submissionInput([attachmentId]), pandadocsSigned: false }]) {
        const response = await fetch(`${baseUrl}/api/submissions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).error, /confirm that Pandadocs is signed/i);
      }

      const response = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(submissionInput([attachmentId])),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.submission.pandadocsSigned, true);
      assert.equal(
        (await Repository.getSubmissionById(body.submission.id))?.pandadocsSigned,
        true
      );
      testSubmissionIds.add(body.submission.id);
    });
  });

  it('uses the configured full amount by default and calculates half amounts server-side', async () => {
    await withServer(async (baseUrl) => {
      const invalidAttachmentId = await uploadTestPhoto(baseUrl);
      const invalidResponse = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...submissionInput([invalidAttachmentId]),
          halfSpiffAmount: 'true',
        }),
      });
      assert.equal(invalidResponse.status, 400);
      assert.match((await invalidResponse.json()).error, /half spiff amount must be a boolean/i);

      const fullAttachmentId = await uploadTestPhoto(baseUrl);
      const fullResponse = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(submissionInput([fullAttachmentId])),
      });
      const fullBody = await fullResponse.json();
      assert.equal(fullResponse.status, 200, JSON.stringify(fullBody));
      testSubmissionIds.add(fullBody.submission.id);
      assert.equal(fullBody.submission.isHalfSpiffAmount, false);
      assert.equal(fullBody.submission.snapshotAmountCents, 10001);

      const halfAttachmentId = await uploadTestPhoto(baseUrl);
      const halfResponse = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...submissionInput([halfAttachmentId]),
          halfSpiffAmount: true,
          amountCents: 1,
        }),
      });
      const halfBody = await halfResponse.json();
      assert.equal(halfResponse.status, 200, JSON.stringify(halfBody));
      testSubmissionIds.add(halfBody.submission.id);
      assert.equal(halfBody.submission.isHalfSpiffAmount, true);
      assert.equal(halfBody.submission.snapshotAmountCents, 5001);
      assert.equal(memoryStore.spiffs.find((spiff) => spiff.id === testSpiffId)?.amountCents, 10001);

      const fullEmail = memoryStore.emailJobs.find((job) => job.submissionId === fullBody.submission.id);
      const halfEmail = memoryStore.emailJobs.find((job) => job.submissionId === halfBody.submission.id);
      assert.match(fullEmail?.renderedBodyHtml || '', /\$100\.01/);
      assert.match(fullEmail?.renderedBodyHtml || '', /Half Spiff Amount[\s\S]*No/);
      assert.match(halfEmail?.renderedBodyHtml || '', /\$50\.01/);
      assert.match(halfEmail?.renderedBodyHtml || '', /Half Spiff Amount[\s\S]*Yes/);

      memoryStore.spiffs.find((spiff) => spiff.id === testSpiffId)!.amountCents = 25000;
      const savedFull = await Repository.getSubmissionById(fullBody.submission.id);
      const savedHalf = await Repository.getSubmissionById(halfBody.submission.id);
      assert.equal(savedFull?.snapshotAmountCents, 10001);
      assert.equal(savedFull?.isHalfSpiffAmount, false);
      assert.equal(savedHalf?.snapshotAmountCents, 5001);
      assert.equal(savedHalf?.isHalfSpiffAmount, true);
      const ledgerSubmissions = await Repository.getSubmissions();
      assert.equal(
        ledgerSubmissions.find((submission) => submission.id === fullBody.submission.id)?.snapshotAmountCents,
        10001
      );
      assert.equal(
        ledgerSubmissions.find((submission) => submission.id === halfBody.submission.id)?.isHalfSpiffAmount,
        true
      );
    });
  });

  it('pays once per submission for 1, 2, and 5 lifts and rejects invalid multi-lift requests', async () => {
    const program = memoryStore.spiffs.find((spiff) => spiff.id === testSpiffId)!;
    program.isMultiLift = true;

    for (const halfSpiffAmount of [false, true]) {
      for (const liftCount of [1, 2, 5]) {
        const lifts = await Promise.all(Array.from({ length: liftCount }, async (_, index) => ({
          liftName: `Test Lift ${index + 1}`,
          serialSuffix: `T${liftCount}${index}A`,
          attachmentIds: [await createPendingTestPhoto()],
        })));
        const payload = {
          ...submissionInput([]),
          lifts,
          halfSpiffAmount,
          amountCents: 1,
          idempotencyKey: `multi-payout-${halfSpiffAmount}-${liftCount}-${Date.now()}`,
        };
        const result = await Repository.createSubmission(payload);
        testSubmissionIds.add(result.submission.id);
        assert.equal(result.submission.lifts?.length, liftCount);
        assert.equal(result.submission.snapshotProgramAmountCents, 10001);
        assert.equal(result.submission.snapshotAmountCents, halfSpiffAmount ? 5001 : 10001);
        assert.equal(result.submission.isHalfSpiffAmount, halfSpiffAmount);
        assert.ok(result.submission.lifts?.every((lift) => lift.attachments.length === 1));
        assert.equal(new Set(result.submission.lifts?.map((lift) => lift.id)).size, liftCount);
        const notification = memoryStore.emailJobs.find((job) => job.submissionId === result.submission.id);
        assert.match(notification?.renderedBodyHtml || '', new RegExp(`Number of Lifts[\\s\\S]*${liftCount}`));
        assert.match(notification?.renderedBodyHtml || '', new RegExp(`Lift ${liftCount}: Test Lift ${liftCount}`));
        assert.equal(((notification?.renderedBodyHtml || '').match(/\$100\.01/g) || []).length, halfSpiffAmount ? 0 : 1);
        assert.equal(((notification?.renderedBodyHtml || '').match(/\$50\.01/g) || []).length, halfSpiffAmount ? 1 : 0);
      }
    }

    await withServer(async (baseUrl) => {
      const attachmentIds = await Promise.all([
        uploadTestPhoto(baseUrl),
        uploadTestPhoto(baseUrl),
      ]);
      const response = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...submissionInput([]),
          lifts: [
            { liftName: 'HTTP Lift One', serialSuffix: 'HTTP', attachmentIds: [attachmentIds[0]] },
            { liftName: 'HTTP Lift Two', serialSuffix: 'HTTP', attachmentIds: [attachmentIds[1]] },
          ],
          idempotencyKey: `multi-http-${Date.now()}`,
        }),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      testSubmissionIds.add(body.submission.id);
      assert.equal(body.submission.lifts.length, 2);
      assert.equal(body.submission.snapshotAmountCents, 10001);
      assert.ok(body.submission.attachments.every((attachment: { submissionId: string }) => (
        attachment.submissionId === body.submission.id
      )));
      const corrected = await Repository.correctSubmission(
        body.submission.id,
        'multi-lift-admin@example.test',
        { liftName: 'Corrected Lift One', serialSuffix: 'NEW1' },
        'Correct Lift 1 details in isolated test'
      );
      assert.equal(corrected.lifts?.[0].liftName, 'Corrected Lift One');
      assert.equal(corrected.lifts?.[0].serialSuffix, 'NEW1');
    });

    program.isMultiLift = false;
    await assert.rejects(
      Repository.createSubmission({
        ...submissionInput([]),
        lifts: [
          { liftName: 'First', serialSuffix: 'AB12', attachmentIds: ['photo-a'] },
          { liftName: 'Second', serialSuffix: 'CD34', attachmentIds: ['photo-b'] },
        ],
      }),
      /allows only one lift/i
    );

    program.isMultiLift = true;
    await assert.rejects(
      Repository.createSubmission({ ...submissionInput([]), lifts: [] }),
      /at least one valid lift/i
    );
    await assert.rejects(
      Repository.createSubmission({
        ...submissionInput([]),
        lifts: Array.from({ length: MAX_SUBMISSION_LIFTS + 1 }, (_, index) => ({
          liftName: `Lift ${index + 1}`,
          serialSuffix: `A${String(index).padStart(3, '0')}`,
          attachmentIds: ['unused'],
        })),
      }),
      /cannot include more than 10 lifts/i
    );
    await assert.rejects(
      Repository.createSubmission({
        ...submissionInput([]),
        lifts: [{ liftName: 'No Photo', serialSuffix: 'AB12', attachmentIds: [] }],
      }),
      /attach a sale photo/i
    );
    await assert.rejects(
      Repository.createSubmission({
        ...submissionInput([]),
        lifts: [{ liftName: 'Bad Serial', serialSuffix: 'A', attachmentIds: ['unused'] }],
      }),
      /exactly 4 characters/i
    );
  });

  it('accepts five photos, blocks a sixth server-side, links all five, and limits reviewer access', async () => {
    const allAssertionsPassed = await withServer(async (baseUrl) => {
      const sixAttachmentIds = await Promise.all(
        Array.from({ length: 6 }, () => uploadTestPhoto(baseUrl))
      );
      const sixthPhotoResponse = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(submissionInput(sixAttachmentIds)),
      });
      assert.equal(sixthPhotoResponse.status, 400);
      assert.match((await sixthPhotoResponse.json()).error, /maximum of 5/i);

      const submissionResponse = await fetch(`${baseUrl}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(submissionInput(sixAttachmentIds.slice(0, 5))),
      });
      const submissionBody = await submissionResponse.json();
      assert.equal(submissionResponse.status, 200, JSON.stringify(submissionBody));
      const submissionId = submissionBody.submission.id as string;
      testSubmissionIds.add(submissionId);

      const saved = await Repository.getSubmissionById(submissionId);
      assert.deepEqual(saved?.attachments?.map((attachment) => attachment.id), sixAttachmentIds.slice(0, 5));
      assert.ok(saved?.attachments?.every((attachment) => (
        attachment.submissionId === submissionId && attachment.uploadStatus === 'linked'
      )));

      const adminToken = createSessionToken('caleb@discountforkliftphoenix.com', 'Photo Test Admin', 'Administrator');
      const authHeaders = { Authorization: `Bearer ${adminToken}` };
      const detailsResponse = await fetch(`${baseUrl}/api/admin/submissions/${submissionId}`, {
        headers: authHeaders,
      });
      assert.equal(detailsResponse.status, 200);
      const detailsBody = await detailsResponse.json();
      assert.equal(detailsBody.submission.snapshotBranchName, 'Photo Test Branch');
      assert.deepEqual(detailsBody.submission.attachments.map((attachment: { id: string }) => attachment.id), sixAttachmentIds.slice(0, 5));

      const ledgerResponse = await fetch(`${baseUrl}/api/admin/submissions`, {
        headers: authHeaders,
      });
      assert.equal(ledgerResponse.status, 200);
      const ledgerBody = await ledgerResponse.json();
      const ledgerSubmission = ledgerBody.submissions.find(
        (submission: { id: string }) => submission.id === submissionId
      );
      assert.equal(ledgerSubmission.snapshotBranchName, 'Photo Test Branch');
      assert.deepEqual(
        ledgerSubmission.attachments.map((attachment: { id: string }) => attachment.id),
        sixAttachmentIds.slice(0, 5)
      );

      const gallery = renderToStaticMarkup(createElement(PhotoPreviewModal, {
        isOpen: true,
        onClose: () => {},
        attachments: ledgerSubmission.attachments,
        requestId: submissionId,
        adminUser: 'caleb@discountforkliftphoenix.com',
      }));
      for (const attachmentId of sixAttachmentIds.slice(0, 5)) {
        assert.ok(gallery.includes(`/api/admin/attachments/${attachmentId}/view`));
      }
      assert.equal((gallery.match(/<img /g) || []).length, 5);

      for (const attachmentId of sixAttachmentIds.slice(0, 5)) {
        const unauthorized = await fetch(`${baseUrl}/api/admin/attachments/${attachmentId}/view`);
        assert.equal(unauthorized.status, 401);

        const viewResponse = await fetch(`${baseUrl}/api/admin/attachments/${attachmentId}/view`, {
          headers: authHeaders,
        });
        assert.equal(viewResponse.status, 200);
        assert.deepEqual(Buffer.from(await viewResponse.arrayBuffer()), jpegBytes);
      }
      return true;
    });
    assert.equal(allAssertionsPassed, true);
  });
});
