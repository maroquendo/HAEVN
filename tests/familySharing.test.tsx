// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FamilyView from '../components/FamilyView';
import Header from '../components/Header';
import type { Family, User } from '../types';

const owner: User = { id: 'owner', name: 'Owner', avatarUrl: '', role: 'parent', status: 'active' };
const adult: User = { id: 'adult', name: 'Grandma', avatarUrl: '', role: 'parent', status: 'active' };
const child: User = { id: 'child', name: 'Avery', avatarUrl: '', role: 'child', status: 'active' };
const secondChild: User = { ...child, id: 'child2', name: 'Sam' };
const family: Family = { id: 'family', name: 'Test', avatarUrl: '', ownerId: owner.id, members: [owner, adult, child, secondChild] };
const props = {
  family, currentUser: owner,
  onAddMember: vi.fn().mockResolvedValue({ ...child, joinPin: '123456' }),
  onEditMember: vi.fn(), onRemoveMember: vi.fn(), onResetPin: vi.fn(),
  onSuspendChild: vi.fn(), onUnsuspendChild: vi.fn(), onUpdateSharingRules: vi.fn(),
};
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); });

describe('sharing permissions', () => {
  it('blocks concurrent saves, reports failed writes, and rolls the checkbox back for retry', async () => {
    let reject!: (reason: Error) => void;
    const update = vi.fn().mockReturnValue(new Promise((_, fail) => { reject = fail; }));
    render(<FamilyView {...props} onUpdateSharingRules={update} />);
    fireEvent.click(screen.getByRole('button', { name: /Sharing Rules/ }));
    const first = screen.getByRole('checkbox', { name: 'Allow Grandma to share with Avery' });
    const second = screen.getByRole('checkbox', { name: 'Allow Grandma to share with Sam' });
    fireEvent.click(first);
    expect(first).toHaveProperty('checked', false);
    expect(second).toHaveProperty('disabled', true);
    fireEvent.click(second);
    expect(update).toHaveBeenCalledOnce();
    await act(async () => reject(new Error('Permissions could not be saved.')));
    expect(screen.getByRole('alert').textContent).toContain('could not be saved');
    expect(first).toHaveProperty('checked', true);
    expect(first).toHaveProperty('disabled', false);
  });

  it('retains successful toggles before a remote snapshot arrives, including an explicit empty allowance', async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    render(<FamilyView {...props} onUpdateSharingRules={update} />);
    fireEvent.click(screen.getByRole('button', { name: /Sharing Rules/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow Grandma to share with Avery' }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Allow Grandma to share with Sam' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow Grandma to share with Sam' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][0]).toEqual({ adult: [] });
    expect(screen.getByRole('checkbox', { name: 'Allow Owner to share with Avery' })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Allow Owner to share with Avery' })).toHaveProperty('disabled', true);
  });

  it('keeps permissions read-only for an invited adult', () => {
    render(<FamilyView {...props} currentUser={adult} />);
    fireEvent.click(screen.getByRole('button', { name: /Sharing Rules/ }));
    expect(screen.getByText('Only the family owner can change sharing permissions.')).toBeDefined();
    expect(screen.getAllByRole('checkbox').every(input => (input as HTMLInputElement).disabled)).toBe(true);
  });
});

describe('family member controls', () => {
  it('issues only one PIN when the reset button is tapped twice before the first render', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let resolve!: (pin: string) => void;
    const reset = vi.fn().mockReturnValue(new Promise<string>(done => { resolve = done; }));
    render(<FamilyView {...props} onResetPin={reset} initialMemberId={child.id} />);
    const button = screen.getByRole('button', { name: 'Reset PIN' });
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(reset).toHaveBeenCalledOnce();
    await act(async () => resolve('654321'));
    expect(await screen.findByText('654321')).toBeDefined();
  });

  it('opens the exact member selected from the graph and handles the selection once', async () => {
    const handled = vi.fn();
    render(<FamilyView {...props} initialMemberId={child.id} onInitialMemberHandled={handled} />);
    expect(screen.getByRole('dialog', { name: 'Avery' })).toBeDefined();
    expect(handled).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Avery' })).toBeNull());
  });

  it('keeps a custom relationship editable even when its name starts with a preset', async () => {
    render(<FamilyView {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.change(screen.getByLabelText('Display Name'), { target: { value: 'Jamie' } });
    fireEvent.change(screen.getByLabelText('Relationship Role'), { target: { value: 'Custom' } });
    fireEvent.change(screen.getByLabelText('Custom relationship'), { target: { value: 'Dad' } });
    expect(screen.getByLabelText('Custom relationship')).toBeDefined();
    fireEvent.change(screen.getByLabelText('Custom relationship'), { target: { value: "Dad's friend" } });
    fireEvent.click(screen.getByRole('button', { name: 'Create PIN Account' }));
    await waitFor(() => expect(props.onAddMember).toHaveBeenCalledWith('Jamie', 'child', undefined, "Dad's friend"));
  });

  it('opens member management from the keyboard and omits removal for the owner', () => {
    const view = render(<FamilyView {...props} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Manage Avery' }), { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: 'Avery' })).toBeDefined();
    view.rerender(<FamilyView {...props} initialMemberId={owner.id} />);
    expect(screen.getByRole('dialog', { name: 'Owner' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Remove from Family' })).toBeNull();
  });
});

it('dismisses the mobile user menu with an outside touch or Escape', () => {
  render(<Header currentUser={owner} currentFamily={family} onSwitchProfile={vi.fn()} onAddVideoClick={vi.fn()} onLogout={vi.fn()} />);
  const menu = screen.getByRole('button', { name: 'Open user menu' });
  fireEvent.click(menu);
  expect(menu.getAttribute('aria-expanded')).toBe('true');
  fireEvent.pointerDown(document.body, { pointerType: 'touch' });
  expect(menu.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(menu);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(menu.getAttribute('aria-expanded')).toBe('false');
});
