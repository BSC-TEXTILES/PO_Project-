import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WorkflowNav from '../src/components/WorkflowNav.jsx';
import Sidebar from '../src/components/Sidebar.jsx';
import ImageRightsDialog from '../src/components/ImageRightsDialog.jsx';
import api from '../src/api.js';

const auth = vi.hoisted(() => ({ user: { id: 'test-only', roles: [], permissions: [], isSuperAdmin: false } }));
vi.mock('../src/auth.jsx', () => ({ useAuth: () => auth }));
vi.mock('../src/api.js', () => ({ default: { get: vi.fn(), post: vi.fn() }, errMessage: (e) => e.message, assetUrl: (u) => u }));

const STAGES = [
  { key: 'requests', label: 'Purchase Requests', step: 1, count: 2, attention: 0 },
  { key: 'acknowledgement', label: 'Vendor Acknowledgement', step: 9, count: 1, attention: 1 },
  { key: 'completed', label: 'Completed Orders', step: 14, count: 0, attention: 0 },
];
const mount = (node) => render(<MemoryRouter>{node}</MemoryRouter>);

beforeEach(() => {
  api.get.mockReset();
  api.get.mockImplementation((path) => Promise.resolve(path === '/workflow/summary'
    ? { data: { data: STAGES, generatedAt: '2026-12-11T10:00:00Z' } }
    : { data: { data: [] } }));
  auth.user = { id: 'test-only', roles: [], permissions: [], isSuperAdmin: false };
});

describe('live workflow navigation', () => {
  it('shows each permitted stage with its database count and links to the stage records', async () => {
    auth.user.permissions = ['po.view', 'requisitions.view'];
    mount(<WorkflowNav user={auth.user} collapsed={false} />);
    const ack = await screen.findByRole('link', { name: /Step 9: Vendor Acknowledgement, 1 open, 1 need attention/ });
    expect(ack.getAttribute('href')).toBe('/workflow/acknowledgement');
    expect(screen.getByRole('link', { name: /Step 1: Purchase Requests, 2 open/ }).className).toMatch(/has/);
    expect(screen.getByRole('link', { name: /Step 14: Completed Orders, 0 open/ }).className).not.toMatch(/has/);
    expect(api.get).toHaveBeenCalledWith('/workflow/summary');
  });

  it('is not requested at all for a user without any workflow permission', () => {
    auth.user.permissions = ['products.view'];
    const { container } = mount(<WorkflowNav user={auth.user} collapsed={false} />);
    expect(api.get).not.toHaveBeenCalledWith('/workflow/summary');
    expect(container.textContent).toBe('');
  });
});

describe('nine-module navigation', () => {
  it('groups links under the nine modules for an administrator', async () => {
    auth.user = { id: 'admin', roles: ['super_admin'], permissions: [], isSuperAdmin: true };
    mount(<Sidebar collapsed={false} onToggle={() => {}} onCloseMobile={() => {}} />);
    for (const m of ['Dashboard', 'Products', 'Suppliers', 'Purchase Orders', 'Approvals', 'Goods Receiving', 'Inventory', 'Reports', 'Administration']) {
      expect(screen.getAllByText(m, { selector: 'summary' }).length).toBe(1);
    }
    expect(screen.getByRole('link', { name: 'Purchase Requests' }).getAttribute('href')).toBe('/requisitions');
    expect(screen.getByRole('link', { name: 'Stock Balances' }).getAttribute('href')).toBe('/inventory');
    await screen.findByText('Live Workflow', { selector: 'summary' });
  });

  it('hides sourcing and finance links without their permissions', () => {
    auth.user.permissions = ['po.view'];
    mount(<Sidebar collapsed={false} onToggle={() => {}} onCloseMobile={() => {}} />);
    expect(screen.queryByRole('link', { name: 'Purchase Requests' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Invoices & Payments' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Vendor Portal Access' })).toBeNull();
  });
});

describe('image rights before upload', () => {
  it('requires a licence, a source for licensed images and an explicit confirmation', async () => {
    const confirm = vi.fn();
    render(<ImageRightsDialog title="Upload brand logo" files={[{ name: 'logo.png' }]} onCancel={() => {}} onConfirm={confirm} />);
    const upload = screen.getByRole('button', { name: 'Upload' });
    expect(upload.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(upload.disabled).toBe(false); // own photograph: licence prefilled
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'licensed' } });
    expect(upload.disabled).toBe(true); // licensed stock needs licence text and a source
    fireEvent.change(screen.getByLabelText(/Licence \/ permission/), { target: { value: 'Stock licence 42' } });
    fireEvent.change(screen.getByLabelText(/Source URL/), { target: { value: 'https://example.invalid/licence/42' } });
    fireEvent.click(upload);
    await waitFor(() => expect(confirm).toHaveBeenCalledWith({ license: 'Stock licence 42', sourceUrl: 'https://example.invalid/licence/42', attribution: '' }));
  });
});
