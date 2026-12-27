import { describe, expect, it } from 'vitest'
import { renderDeployCenterHtml } from '../src/ui/page.js'

describe('renderDeployCenterHtml', () => {
  it('renders the deploy wizard and quick actions', () => {
    const html = renderDeployCenterHtml({
      projectName: 'Wizard Test',
    })

    expect(html).toContain('id="wizardSteps"')
    expect(html).toContain('Guardar y Deploy')
    expect(html).toContain('Presets')
  })
})
