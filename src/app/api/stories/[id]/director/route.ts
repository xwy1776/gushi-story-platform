import { NextRequest, NextResponse } from 'next/server';
import { getUserIdFromRequest } from '@/lib/auth-helpers';
import { canViewStory, canEditStory } from '@/lib/permissions';
import prisma from '@/lib/prisma';
import { directorManager } from '@/lib/director-manager';

/** 把常见 Prisma/数据库错误翻译成可操作的提示 */
function databaseErrorHint(error: unknown): string | null {
  const code = (error as any)?.code;
  if (code === 'P2021') return '数据库缺少导演状态表（director_states），请先运行 npx prisma db push';
  if (code === 'P1001' || code === 'P1000') return '无法连接数据库，请确认 PostgreSQL 已启动（docker compose up -d postgres）';
  if (code === 'P2025') return '导演状态记录不存在，请刷新后重试';
  return null;
}

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } },
) {
  try {
    const userId = await getUserIdFromRequest(request);
    if (!userId) {
      return NextResponse.json({ error: '请先登录' }, { status: 401 });
    }

    const { id: storyId } = params;
    if (!storyId) {
      return NextResponse.json({ error: '缺少参数' }, { status: 400 });
    }

    const story = await prisma.story.findUnique({ where: { id: storyId } });
    if (!story) return NextResponse.json({ error: '故事不存在' }, { status: 404 });

    if (!canViewStory(story, userId)) {
      return NextResponse.json({ error: '无权查看' }, { status: 403 });
    }

    const state = await directorManager.getOrCreate(storyId);
    return NextResponse.json({ success: true, state });
  } catch (error) {
    console.error('获取导演状态失败:', error);
    return NextResponse.json({ error: databaseErrorHint(error) ?? '获取导演状态失败' }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } },
) {
  try {
    const userId = await getUserIdFromRequest(request);
    if (!userId) {
      return NextResponse.json({ error: '请先登录' }, { status: 401 });
    }

    const { id: storyId } = params;
    if (!storyId) {
      return NextResponse.json({ error: '缺少参数' }, { status: 400 });
    }

    const story = await prisma.story.findUnique({ where: { id: storyId } });
    if (!story) return NextResponse.json({ error: '故事不存在' }, { status: 404 });

    if (!canEditStory(story, userId)) {
      return NextResponse.json({ error: '无权编辑' }, { status: 403 });
    }

    const body = await request.json();
    const { characterStates, worldVariables, activeConstraints, replaceSection } = body;

    const isPlainObject = (v: unknown): v is Record<string, unknown> =>
      !!v && typeof v === 'object' && !Array.isArray(v);

    if (characterStates !== undefined && !isPlainObject(characterStates)) {
      return NextResponse.json({ error: 'characterStates 必须是对象' }, { status: 400 });
    }
    if (worldVariables !== undefined && !isPlainObject(worldVariables)) {
      return NextResponse.json({ error: 'worldVariables 必须是对象' }, { status: 400 });
    }
    if (activeConstraints !== undefined && !Array.isArray(activeConstraints)) {
      return NextResponse.json({ error: 'activeConstraints 必须是数组' }, { status: 400 });
    }

    const updates: any = {};
    if (characterStates) updates.characterStates = characterStates;
    if (worldVariables) updates.worldVariables = worldVariables;
    if (activeConstraints) updates.activeConstraints = activeConstraints;

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: '无有效更新字段' }, { status: 400 });
    }

    // 导演面板的“删除”提交的是去掉目标键后的完整 section；需要整体替换，
    // 否则 updateState 的合并语义会把被删的键保留下来。
    const replaceSections =
      replaceSection === 'characterStates' || replaceSection === 'worldVariables'
        ? [replaceSection]
        : undefined;

    const state = await directorManager.updateState(storyId, updates, { replaceSections });
    if (!state) {
      return NextResponse.json({ error: '更新失败' }, { status: 500 });
    }

    return NextResponse.json({ success: true, state });
  } catch (error) {
    console.error('更新导演状态失败:', error);
    return NextResponse.json({ error: databaseErrorHint(error) ?? '更新导演状态失败' }, { status: 500 });
  }
}
