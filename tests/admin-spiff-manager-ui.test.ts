import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getMultiLiftEditorValue,
  MultiLiftSpiffCheckbox,
} from '../src/components/AdminSpiffManager.js';
import { AddAnotherLiftButton } from '../src/components/RepSubmissionForm.js';
import { getAdminTabsForRole } from '../src/lib/generalManagerAccess.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('multi-lift UI controls', () => {
  it('renders the checkbox visibly after Display Order and before Save Spiff', () => {
    const componentPath = path.join(root, 'src/components/AdminSpiffManager.tsx');
    const source = fs.readFileSync(componentPath, 'utf8');
    const displayOrderIndex = source.indexOf('Display Order');
    const checkboxIndex = source.indexOf('<MultiLiftSpiffCheckbox');
    const saveSpiffIndex = source.indexOf('Save Spiff');

    assert.ok(displayOrderIndex < checkboxIndex && checkboxIndex < saveSpiffIndex);

    const uncheckedMarkup = renderToStaticMarkup(
      React.createElement(MultiLiftSpiffCheckbox, { checked: false, onCheckedChange: () => {} })
    );
    const checkedMarkup = renderToStaticMarkup(
      React.createElement(MultiLiftSpiffCheckbox, { checked: true, onCheckedChange: () => {} })
    );

    assert.match(uncheckedMarkup, /type="checkbox"/);
    assert.match(uncheckedMarkup, /<span>Multi Lift Spiff<\/span>/);
    assert.match(uncheckedMarkup, /border-\[#555555\]/);
    assert.doesNotMatch(uncheckedMarkup, /checked=""/);
    assert.match(checkedMarkup, /checked=""/);
  });

  it('defaults missing values off, reloads saved values, and exposes Spiffs to Administrators', () => {
    assert.equal(getMultiLiftEditorValue(), false);
    assert.equal(getMultiLiftEditorValue({}), false);
    assert.equal(getMultiLiftEditorValue({ isMultiLift: true }), true);
    assert.equal(getMultiLiftEditorValue({ isMultiLift: false }), false);
    assert.ok(getAdminTabsForRole('Administrator').includes('spiffs'));
  });

  it('shows Add Another Lift only for enabled programs below the lift limit', () => {
    const enabledMarkup = renderToStaticMarkup(
      React.createElement(AddAnotherLiftButton, {
        isMultiLift: true,
        liftCount: 1,
        onAdd: () => {},
      })
    );
    const disabledMarkup = renderToStaticMarkup(
      React.createElement(AddAnotherLiftButton, {
        isMultiLift: false,
        liftCount: 1,
        onAdd: () => {},
      })
    );

    assert.match(enabledMarkup, /Add Another Lift/);
    assert.doesNotMatch(disabledMarkup, /Add Another Lift/);
  });
});