import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyContribution, CONTRIBUTION_TYPES } from '../services/contributionType.js';

test('classifies documentation contributions from PR metadata', () => {
    assert.deepEqual(classifyContribution({ title: 'docs: update setup guide', changed_files: 2 }),
        { contributionType: CONTRIBUTION_TYPES.DOCUMENTATION, contributionTypes: ['documentation'] });
});

test('classifies test contributions from labels and title', () => {
    assert.equal(classifyContribution({ title: 'Add regression coverage', changed_files: 3 }).contributionType, CONTRIBUTION_TYPES.TESTS);
});

test('classifies security fixes before other matching categories', () => {
    assert.equal(classifyContribution({ title: 'Add tests for XSS security fix', changed_files: 4 }).contributionType, CONTRIBUTION_TYPES.SECURITY);
});

test('classifies ordinary implementation changes as code', () => {
    assert.equal(classifyContribution({ title: 'Add contribution dashboard', additions: 25 }).contributionType, CONTRIBUTION_TYPES.CODE);
});

test('adds review as a secondary category without replacing the PR category', () => {
    assert.deepEqual(classifyContribution({ title: 'docs: explain API usage', changed_files: 1 }, { reviews: [{ reviewer: 'alice' }] }),
        { contributionType: CONTRIBUTION_TYPES.DOCUMENTATION, contributionTypes: ['documentation', 'review'] });
});

test('uses other when GitHub metadata provides no classification signal', () => {
    assert.deepEqual(classifyContribution({}), { contributionType: CONTRIBUTION_TYPES.OTHER, contributionTypes: ['other'] });
});

test('supports GitHub label objects and label strings', () => {
    assert.equal(classifyContribution({ labels: [{ name: 'security' }] }).contributionType, CONTRIBUTION_TYPES.SECURITY);
    assert.equal(classifyContribution({ labels: ['tests'] }).contributionType, CONTRIBUTION_TYPES.TESTS);
});
