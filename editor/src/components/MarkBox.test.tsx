// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MarkBox } from './MarkBox';

afterEach(cleanup);

function setup() {
  const calls = { onRename: vi.fn(), onDone: vi.fn() };
  render(<MarkBox label="visit" name="visit" taken={['site']} leave={{ label: 'Don’t read it', onClick: vi.fn() }} done="Done" {...calls} />);
  return { ...calls, input: screen.getByLabelText('Name') };
}

describe('MarkBox', () => {
  it('turns what someone types into a column name, and hands it on', () => {
    const { input, onRename, onDone } = setup();
    fireEvent.change(input, { target: { value: 'Visit number' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onRename).toHaveBeenCalledWith('visit_number');
    expect(onDone).toHaveBeenCalledWith('visit_number');
  });

  it('keeps the box open for a name that something else has', () => {
    const { input, onRename, onDone } = setup();
    fireEvent.change(input, { target: { value: 'site' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('alert').textContent).toBe('Something else is called site.');
    expect(onRename).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });
});
