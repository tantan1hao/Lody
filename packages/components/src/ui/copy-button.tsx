'use client';

import { useTranslation } from 'react-i18next';
import React, { useState } from 'react';

import { Check, Copy } from 'lucide-react';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';

export const CopyButton = ({
  value,
  className,
  ...props
}: {
  value: string;
  className?: string;
} & React.ComponentProps<'button'>) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (!value) return;
    e.stopPropagation();
    void navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => {
      setCopied(false);
    }, 2000);
  };

  return (
    <Button
      variant="ghost"
      size="sm"
      data-state={copied ? 'copied' : 'not-copied'}
      {...props}
      className={cn('transition-opacity relative shrink-0', className)}
      onClick={handleCopy}
    >
      <span className="sr-only">{t('common.copy')}</span>
      <Check
        className={cn(
          'w-2 h-2 absolute inset-0 m-auto transition-all duration-200',
          copied ? 'opacity-100 blur-0 scale-100' : 'opacity-0 blur-xs scale-75'
        )}
        aria-label={t('common.copied')}
      />
      <Copy
        className={cn(
          'w-2 h-2 absolute inset-0 m-auto transition-all duration-200',
          !copied ? 'opacity-100 blur-0 scale-100' : 'opacity-0 blur-xs scale-75'
        )}
        aria-label={t('common.copy')}
      />
    </Button>
  );
};
