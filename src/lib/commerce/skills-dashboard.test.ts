import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { getSkillsDashboardData } from './skills-dashboard';

describe('skills dashboard package health', () => {
  it('reports every core Skill as a complete, immutable release package', async () => {
    const dashboard = await getSkillsDashboardData();

    expect(dashboard.skills.map((skill) => skill.id).sort()).toEqual([
      'commerce-data-registry',
      'commerce-entity-resolver',
      'commerce-market-data',
      'commerce-master-data',
      'commerce-metrics',
      'commerce-product-images',
      'commerce-rule-review',
      'dashboard-visualization',
      'data-quality',
      'image-extraction',
      'platform-ui-product-design',
      'query-rewrite',
      'run-planner',
    ]);
    expect(dashboard.totals.error).toBe(0);
    expect(dashboard.totals.warning).toBe(0);
    for (const skill of dashboard.skills) {
      expect(skill.health).toMatchObject({ status: 'ok', missing: [] });
      expect(skill.source.hasAgents).toBe(true);
      expect(skill.source.hasReferences).toBe(true);
      expect(skill.source.hasScripts).toBe(true);
      expect(skill.references.length).toBeGreaterThan(0);
      expect(skill.scripts.length).toBeGreaterThan(0);
      const snapshot = skill.changelog.currentRelease?.snapshot;
      expect(snapshot?.exists).toBe(true);
      const archive = await readFile(snapshot!.packagePath);
      expect(createHash('sha256').update(archive).digest('hex')).toBe(skill.lock.packageSha256);
    }
  });
});
