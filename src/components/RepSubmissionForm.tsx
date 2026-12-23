import React, { useState, useEffect, useCallback } from 'react';
import { Truck, CheckCircle, AlertTriangle, ShieldCheck, Info, Loader2, ArrowRight, Plus, X } from 'lucide-react';
import { SalePhotoUpload } from './SalePhotoUpload';
import { formatDollars, validateSerialSuffix } from '../lib/formatters';
import { getPhoenixTodayString } from '../lib/timezone';
import { getPhotoCountError, MAX_SUBMISSION_LIFTS } from '../lib/photoAttachments';
import { Branch, SalesRep, Spiff, SpiffSubmission } from '../lib/repository';
import { getRepsForBranch, retainRepForBranch } from '../lib/branchAssignments';

interface RepSubmissionFormProps {
  onSubmissionSuccess: (submission: SpiffSubmission) => void;
  onAdminLoginClick: () => void;
}

interface LiftDraft {
  id: string;
  liftName: string;
  serialSuffix: string;
  attachmentIds: string[];
  isUploading: boolean;
}

const createLiftDraft = (index: number): LiftDraft => ({
  id: `lift_${index}_${Date.now()}`,
  liftName: '',
  serialSuffix: '',
  attachmentIds: [],
  isUploading: false,
});

export function removeLiftDraft<T extends { id: string }>(lifts: T[], liftId: string): T[] {
  return lifts.filter((lift) => lift.id !== liftId);
}

export function AddAnotherLiftButton({
  isMultiLift,
  liftCount,
  onAdd,
}: {
  isMultiLift: boolean;
  liftCount: number;
  onAdd: () => void;
}) {
  if (!isMultiLift || liftCount >= MAX_SUBMISSION_LIFTS) return null;

  return (
    <button
      type="button"
      onClick={onAdd}
      className="inline-flex items-center gap-2 rounded border border-[#666] px-3 py-2 text-sm font-semibold text-white hover:bg-[#383838]"
    >
      <Plus className="h-4 w-4" /> Add Another Lift
    </button>
  );
}

export const RepSubmissionForm: React.FC<RepSubmissionFormProps> = ({
  onSubmissionSuccess,
  onAdminLoginClick,
}) => {
  const [reps, setReps] = useState<SalesRep[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [spiffs, setSpiffs] = useState<Spiff[]>([]);
  const [isLoadingConfig, setIsLoadingConfig] = useState(true);

  // Form Fields
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [selectedRepId, setSelectedRepId] = useState('');
  const [lifts, setLifts] = useState<LiftDraft[]>([createLiftDraft(1)]);
  const [saleDate, setSaleDate] = useState(getPhoenixTodayString());
  const [selectedSpiffId, setSelectedSpiffId] = useState('');
  const [halfSpiffAmount, setHalfSpiffAmount] = useState(false);
  const [pandadocsSigned, setPandadocsSigned] = useState(false);
  const [pandadocsError, setPandadocsError] = useState(false);
  const [notes, setNotes] = useState('');
  const updateLiftAttachments = useCallback((attachmentIds: string[], liftId?: string) => {
    if (!liftId) return;
    setLifts((current) => current.map((lift) => lift.id === liftId ? { ...lift, attachmentIds } : lift));
  }, []);
  const updateLiftUploading = useCallback((isUploading: boolean, liftId?: string) => {
    if (!liftId) return;
    setLifts((current) => current.map((lift) => lift.id === liftId ? { ...lift, isUploading } : lift));
  }, []);

  // Submission States
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => `idem_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`);

  // Fetch active branches, reps, and spiffs
  const loadConfig = async () => {
    setIsLoadingConfig(true);
    try {
      const [branchesRes, repsRes, spiffsRes] = await Promise.all([
        fetch('/api/branches').then((r) => r.json()),
        fetch('/api/reps').then((r) => r.json()),
        fetch('/api/spiffs').then((r) => r.json()),
      ]);
      setBranches(branchesRes.branches || []);
      setReps(repsRes.reps || []);
      setSpiffs(spiffsRes.spiffs || []);
    } catch (err) {
      console.error('Failed to load reps or spiffs configuration:', err);
    } finally {
      setIsLoadingConfig(false);
    }
  };

  useEffect(() => {
    loadConfig();
  }, []);

  const selectedSpiff = spiffs.find((s) => s.id === selectedSpiffId);
  const selectedRep = reps.find((r) => r.id === selectedRepId);
  const branchReps = getRepsForBranch(reps, branches, selectedBranchId);

  const isUploadingPhotos = lifts.some((lift) => lift.isUploading);

  const handleSerialChange = (liftId: string, e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    setLifts((current) => current.map((lift) => lift.id === liftId ? { ...lift, serialSuffix: val } : lift));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!pandadocsSigned) {
      setPandadocsError(true);
      setFormError('Please confirm that Pandadocs is signed before submitting.');
      return;
    }
    setPandadocsError(false);

    // Client-side quick checks
    if (!selectedBranchId) {
      setFormError('Please select your branch.');
      return;
    }
    if (!selectedRepId) {
      setFormError('Please select your sales representative name.');
      return;
    }
    if (selectedRep && (!selectedRep.email || !selectedRep.email.trim())) {
      setFormError(
        `Sales rep "${selectedRep.name}" is missing a configured notification email address. An administrator must configure an email in Rep Management before requests can be submitted.`
      );
      return;
    }
    if (!lifts.length || lifts.length > MAX_SUBMISSION_LIFTS) {
      setFormError(`A submission must include between 1 and ${MAX_SUBMISSION_LIFTS} lifts.`);
      return;
    }
    const checkedLifts = lifts.map((lift, index) => ({
      ...lift,
      serialCheck: validateSerialSuffix(lift.serialSuffix),
      photoError: getPhotoCountError(lift.attachmentIds.length),
      label: `Lift ${index + 1}`,
    }));
    const invalidLift = checkedLifts.find((lift) => !lift.liftName.trim() || !lift.serialCheck.isValid || lift.photoError);
    if (invalidLift) {
      setFormError(`${invalidLift.label}: ${!invalidLift.liftName.trim() ? 'enter the lift name / model.' : !invalidLift.serialCheck.isValid ? invalidLift.serialCheck.error || 'serial suffix must be exactly 4 characters.' : invalidLift.photoError}`);
      return;
    }
    if (!saleDate) {
      setFormError('Please select the sale date.');
      return;
    }
    if (!selectedSpiffId) {
      setFormError('Please select the eligible spiff program.');
      return;
    }
    if (isUploadingPhotos) {
      setFormError('Please wait for all sale photos to finish uploading.');
      return;
    }

    setIsSubmitting(true);

    try {
      const res = await fetch('/api/submissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repId: selectedRepId,
          branchId: selectedBranchId,
          spiffId: selectedSpiffId,
          halfSpiffAmount,
          pandadocsSigned,
          lifts: checkedLifts.map((lift) => ({
            liftName: lift.liftName.trim(),
            serialSuffix: lift.serialCheck.normalized,
            attachmentIds: lift.attachmentIds,
          })),
          saleDate,
          notes: notes.trim() || undefined,
          idempotencyKey,
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Server rejected submission.');
      }

      // Confirm the photo has uploaded successfully, passed validation, and been linked to the saved request
      if (!data.submission || !(data.submission.attachments?.length || data.submission.attachment)) {
        throw new Error('Photo attachment was not successfully verified and linked to the saved request.');
      }

      // Generate a new idempotency key for any next submission attempt
      setIdempotencyKey(`idem_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`);
      onSubmissionSuccess(data.submission);
    } catch (err: any) {
      console.error('Submission failed:', err);
      setFormError(err.message || 'Submission failed. Please check your connection and try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isLoadingConfig) {
    return (
      <div className="max-w-2xl mx-auto py-16 px-4 text-center">
        <Loader2 className="w-8 h-8 animate-spin text-[#95EA00] mx-auto mb-3" />
        <p className="text-sm font-medium text-gray-300">Loading sales spiff program options...</p>
      </div>
    );
  }

  // Requirement: "If no reps or spiffs have been configured, show a helpful message rather than an unusable form."
  if (branches.length === 0 || reps.length === 0 || spiffs.length === 0) {
    return (
      <div className="max-w-xl mx-auto my-12 p-8 bg-[#2d2d2d] border border-[#444444] rounded-xl shadow-lg text-center">
        <div className="w-12 h-12 bg-amber-950/60 text-amber-400 rounded-full flex items-center justify-center mx-auto mb-4 border border-amber-800">
          <Info className="w-6 h-6" />
        </div>
        <h2 className="text-lg font-bold text-white mb-2">Setup Required by Administrator</h2>
        <p className="text-sm text-gray-300 mb-6 leading-relaxed">
          {branches.length === 0 && reps.length === 0 && spiffs.length === 0
            ? 'No sales representatives or spiff programs have been added to the system yet.'
            : branches.length === 0
            ? 'No active branches are currently configured.'
            : reps.length === 0
            ? 'No active sales representatives are currently configured.'
            : 'No active spiff programs are currently available for submission.'}
          <br />
          Please log in as an administrator to configure active reps and spiff programs.
        </p>
        <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
          <button
            onClick={onAdminLoginClick}
            className="w-full sm:w-auto inline-flex items-center justify-center space-x-2 px-5 py-2.5 bg-[#A559BD] hover:bg-[#934da9] text-white font-bold text-sm rounded-lg shadow-sm transition-colors"
          >
            <ShieldCheck className="w-4 h-4 text-[#95EA00]" />
            <span>Admin Portal Login</span>
          </button>
          <button
            onClick={loadConfig}
            className="w-full sm:w-auto px-4 py-2.5 border border-[#444444] hover:bg-[#383838] text-gray-200 font-medium text-sm rounded-lg transition-colors"
          >
            Refresh Form
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto py-8 px-4 sm:px-6">
      <div className="mb-6">
        <div className="flex items-center space-x-2 text-xs font-bold uppercase tracking-wider text-[#95EA00] mb-1">
          <span>Discount Forklift</span>
        </div>
        <h1 className="text-2xl font-extrabold tracking-tight text-white">
          Sales Spiff Request Form
        </h1>
        <p className="text-sm text-gray-300 mt-1">
          Submit your closed forklift sale for manager review and cash spiff payroll authorization.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="bg-[#2d2d2d] border border-[#444444] rounded-xl shadow-xl p-6 space-y-6">
        {/* Form Error Banner */}
        {formError && (
          <div className="flex items-start space-x-3 p-3.5 bg-rose-950/50 border border-rose-800 rounded-lg text-rose-200 text-sm">
            <AlertTriangle className="w-5 h-5 text-rose-400 flex-shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="font-bold text-xs uppercase tracking-wider text-rose-300">Please Review</p>
              <p className="text-xs text-rose-200 mt-0.5">{formError}</p>
            </div>
          </div>
        )}

        {/* 1. Branch */}
        <div>
          <label htmlFor="branchSelect" className="block text-sm font-semibold text-white mb-1.5">
            Branch <span className="text-rose-400">*</span>
          </label>
          <select
            id="branchSelect"
            value={selectedBranchId}
            onChange={(e) => {
              const nextBranchId = e.target.value;
              setSelectedBranchId(nextBranchId);
              setSelectedRepId((currentRepId) =>
                retainRepForBranch(currentRepId, nextBranchId, reps, branches)
              );
              setFormError(null);
            }}
            className="w-full bg-[#1e1e1e] border border-[#444444] rounded-lg px-3.5 py-2.5 text-sm text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#95EA00] focus:border-[#95EA00] transition-colors shadow-inner"
            required
          >
            <option value="" className="text-gray-400">Select your branch...</option>
            {branches.filter((branch) => branch.isActive).map((branch) => (
              <option key={branch.id} value={branch.id} className="bg-[#1e1e1e] text-white">
                {branch.name}
              </option>
            ))}
          </select>
        </div>

        {/* 2. Sales Rep Name */}
        <div>
          <label htmlFor="repSelect" className="block text-sm font-semibold text-white mb-1.5">
            Sales Representative <span className="text-rose-400">*</span>
          </label>
          <select
            id="repSelect"
            value={selectedRepId}
            onChange={(e) => {
              setSelectedRepId(e.target.value);
              setFormError(null);
            }}
            className="w-full bg-[#1e1e1e] border border-[#444444] rounded-lg px-3.5 py-2.5 text-sm text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#95EA00] focus:border-[#95EA00] transition-colors shadow-inner"
            required
            disabled={!selectedBranchId}
          >
            <option value="" className="text-gray-400">
              {selectedBranchId ? 'Select your name...' : 'Select a branch first...'}
            </option>
            {branchReps.map((r) => (
              <option key={r.id} value={r.id} className="bg-[#1e1e1e] text-white">
                {r.name} {r.branch ? `(${r.branch})` : ''} {!r.email ? '— [Email Required]' : ''}
              </option>
            ))}
          </select>
          {selectedBranchId && branchReps.length === 0 && (
            <p className="mt-1.5 text-xs text-amber-300">
              No active sales reps are assigned to this branch. Ask an administrator to update Rep Management.
            </p>
          )}

          {/* Submitting rep email status display */}
          {selectedRep && (
            <div className="mt-2 text-xs">
              {selectedRep.email ? (
                <div className="flex items-center space-x-1.5 text-gray-300 bg-[#242424] border border-[#444444] px-3 py-1.5 rounded-lg">
                  <span className="font-semibold text-gray-200">Notification Email:</span>
                  <span className="font-mono text-[#95EA00]">{selectedRep.email}</span>
                  <span className="text-[11px] text-gray-400 italic">(Locked / Managed by office)</span>
                </div>
              ) : (
                <div className="p-3 bg-rose-950/50 border border-rose-800 rounded-lg text-xs text-rose-200 flex items-start space-x-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold block text-rose-300">Email Address Required:</span>
                    <span>
                      {selectedRep.name} does not have an email address configured. An office administrator must configure a notification email in Rep Management before requests can be submitted.
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {lifts.map((lift, index) => (
          <section key={lift.id} className="space-y-4 border-t border-[#444444] pt-4">
            <div className="flex items-center justify-between">
              {selectedSpiff?.isMultiLift && <h2 className="text-sm font-bold text-white">Lift {index + 1}</h2>}
              {index > 0 && (
                <button
                  type="button"
                  onClick={() => setLifts((current) => removeLiftDraft(current, lift.id))}
                  className="inline-flex items-center gap-1 text-xs text-rose-300 hover:text-rose-200"
                  aria-label={`Remove Lift ${index + 1}`}
                >
                  <X className="h-3.5 w-3.5" /> Remove lift
                </button>
              )}
            </div>
            <div>
              <label htmlFor={`lift-name-${lift.id}`} className="block text-sm font-semibold text-white mb-1.5">
                {selectedSpiff?.isMultiLift ? 'Lift Name / Model' : 'Lift Name'} <span className="text-rose-400">*</span>
              </label>
              <input
                id={`lift-name-${lift.id}`}
                type="text"
                value={lift.liftName}
                onChange={(e) => setLifts((current) => current.map((entry) => entry.id === lift.id ? { ...entry, liftName: e.target.value } : entry))}
                className="w-full bg-[#1e1e1e] border border-[#444444] rounded-lg px-3.5 py-2.5 text-sm text-gray-100 placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#95EA00] focus:border-[#95EA00] shadow-inner"
                required
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor={`lift-serial-${lift.id}`} className="block text-sm font-semibold text-white">
                    Serial Number Suffix <span className="text-rose-400">*</span>
                  </label>
                  <span className="text-[11px] text-[#95EA00] font-mono">Last 4 chars</span>
                </div>
                <input
                  id={`lift-serial-${lift.id}`}
                  type="text"
                  placeholder="0042"
                  maxLength={4}
                  value={lift.serialSuffix}
                  onChange={(e) => handleSerialChange(lift.id, e)}
                  className="w-full font-mono uppercase text-base tracking-widest bg-[#1e1e1e] border border-[#444444] rounded-lg px-3.5 py-2.5 text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#95EA00] focus:border-[#95EA00] shadow-inner"
                  required
                />
              </div>
              {index === 0 && (
                <div>
                  <label htmlFor="saleDate" className="block text-sm font-semibold text-white mb-1.5">
                    Sale Date <span className="text-rose-400">*</span>
                  </label>
                  <input
                    id="saleDate"
                    type="date"
                    value={saleDate}
                    onChange={(e) => setSaleDate(e.target.value)}
                    className="w-full bg-[#1e1e1e] border border-[#444444] rounded-lg px-3.5 py-2.5 text-sm text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#95EA00] focus:border-[#95EA00] shadow-inner"
                    required
                  />
                </div>
              )}
            </div>
            <SalePhotoUpload
              key={`photos-${lift.id}`}
              liftId={lift.id}
              repId={selectedRepId}
              onAttachmentsChange={updateLiftAttachments}
              onUploadStateChange={updateLiftUploading}
            />
          </section>
        ))}

        <AddAnotherLiftButton
          isMultiLift={Boolean(selectedSpiff?.isMultiLift)}
          liftCount={lifts.length}
          onAdd={() => setLifts((current) => [...current, createLiftDraft(current.length + 1)])}
        />

        {/* 4. Eligible Spiff Program Selection */}
        <div>
          <label htmlFor="spiffSelect" className="block text-sm font-semibold text-white mb-1.5">
            Eligible Spiff Program <span className="text-rose-400">*</span>
          </label>
          <select
            id="spiffSelect"
            value={selectedSpiffId}
            onChange={(e) => {
              const nextSpiff = spiffs.find((spiff) => spiff.id === e.target.value);
              if (nextSpiff && !nextSpiff.isMultiLift && lifts.length > 1) {
                const discard = window.confirm('Switching to a single-lift program will discard the additional lift entries and their photos. Continue?');
                if (!discard) return;
                setLifts((current) => current.slice(0, 1));
              }
              setSelectedSpiffId(e.target.value);
            }}
            className="w-full bg-[#1e1e1e] border border-[#444444] rounded-lg px-3.5 py-2.5 text-sm text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#95EA00] focus:border-[#95EA00] shadow-inner"
            required
          >
            <option value="" className="text-gray-400">Select qualifying spiff program...</option>
            {spiffs.map((s) => (
              <option key={s.id} value={s.id} className="bg-[#1e1e1e] text-white">
                {s.name} ({formatDollars(s.amountCents)})
              </option>
            ))}
          </select>

          <label className="mt-3 flex items-center gap-2 text-sm font-medium text-gray-200">
            <input
              type="checkbox"
              checked={halfSpiffAmount}
              onChange={(e) => setHalfSpiffAmount(e.target.checked)}
              className="h-4 w-4 rounded border-[#444444] bg-[#1e1e1e] accent-[#95EA00] focus:ring-2 focus:ring-[#95EA00]"
            />
            Half spiff amount
          </label>

          {/* Show selected spiff description, requirements, and amount before submission */}
          {selectedSpiff && (
            <div className="mt-3 p-4 bg-[#242424] border border-[#444444] rounded-lg space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-bold text-sm text-white">{selectedSpiff.name}</span>
                <span className="text-base font-extrabold text-[#95EA00] bg-[#1e1e1e] px-2.5 py-0.5 rounded border border-[#444444] shadow-xs">
                  {formatDollars(halfSpiffAmount ? Math.round(selectedSpiff.amountCents / 2) : selectedSpiff.amountCents)}
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-2 text-xs text-gray-300">
                <div><dt className="inline">Configured amount: </dt><dd className="inline font-semibold text-white">{formatDollars(selectedSpiff.amountCents)}</dd></div>
                <div><dt className="inline">Lifts: </dt><dd className="inline font-semibold text-white">{lifts.length}</dd></div>
                <div><dt className="inline">Half spiff: </dt><dd className="inline font-semibold text-white">{halfSpiffAmount ? 'Yes' : 'No'}</dd></div>
                <div><dt className="inline">Payout for submission: </dt><dd className="inline font-bold text-[#95EA00]">{formatDollars(halfSpiffAmount ? Math.round(selectedSpiff.amountCents / 2) : selectedSpiff.amountCents)}</dd></div>
              </dl>
              <p className="text-xs text-gray-300 leading-relaxed">
                {selectedSpiff.description}
              </p>
              <div className="pt-2 border-t border-[#383838]">
                <p className="text-[11px] font-bold uppercase tracking-wider text-[#95EA00]">
                  Eligibility Requirements:
                </p>
                <p className="text-xs text-gray-300 mt-0.5 italic">
                  {selectedSpiff.eligibilityRequirements}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* 6. Notes */}
        <div>
          <label htmlFor="notes" className="block text-sm font-semibold text-white mb-1.5">
            Notes <span className="text-gray-400 font-normal text-xs">(Optional)</span>
          </label>
          <textarea
            id="notes"
            rows={3}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full bg-[#1e1e1e] border border-[#444444] rounded-lg px-3.5 py-2 text-sm text-gray-100 placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#95EA00] focus:border-[#95EA00] shadow-inner"
          />
        </div>

        <div
          className={`rounded-lg border p-4 ${
            pandadocsError ? 'border-rose-700 bg-rose-950/30' : 'border-[#444444] bg-[#242424]'
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <label htmlFor="pandadocsSigned" className="flex items-center gap-2 text-sm font-semibold text-white">
              <input
                id="pandadocsSigned"
                type="checkbox"
                checked={pandadocsSigned}
                aria-required="true"
                aria-invalid={pandadocsError}
                aria-describedby={pandadocsError ? 'pandadocs-signed-error' : undefined}
                onChange={(event) => {
                  setPandadocsSigned(event.target.checked);
                  setPandadocsError(false);
                  setFormError(null);
                }}
                className="h-4 w-4 rounded border-[#444444] bg-[#1e1e1e] accent-[#95EA00] focus:ring-2 focus:ring-[#95EA00]"
              />
              <span>Pandadocs signed</span>
            </label>
            <span className="text-xs font-semibold text-rose-300">Required</span>
          </div>
          {pandadocsError && (
            <p id="pandadocs-signed-error" className="mt-2 text-xs text-rose-200" role="alert">
              Please check this box to confirm that Pandadocs is signed.
            </p>
          )}
        </div>

        {/* Submit Button */}
        <div className="pt-3 border-t border-[#383838] flex flex-col sm:flex-row items-center justify-between gap-4">
          <p className="text-xs text-gray-400 order-2 sm:order-1">
            Submission triggers an automated manager notification email.
          </p>

          <button
            type="submit"
            disabled={isSubmitting || isUploadingPhotos}
            className="w-full sm:w-auto order-1 sm:order-2 inline-flex items-center justify-center space-x-2 px-6 py-3 bg-[#A559BD] hover:bg-[#934da9] active:bg-[#7e3895] text-white font-bold text-sm rounded-lg shadow-md disabled:opacity-50 disabled:cursor-not-allowed transition-all"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin text-white" />
                <span>Validating & Submitting...</span>
              </>
            ) : (
              <>
                <span>Submit Spiff Request</span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
        </div>
      </form>

      {/* Discreet footer admin link */}
      <div className="mt-8 text-center">
        <button
          onClick={onAdminLoginClick}
          className="text-xs text-gray-400 hover:text-[#95EA00] underline transition-colors"
        >
          Administrator / Office Manager Login
        </button>
      </div>
    </div>
  );
};
