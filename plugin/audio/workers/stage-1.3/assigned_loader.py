"""Construct model metadata while preserving the upstream positional initializer."""

from unittest.mock import patch


def skeleton_from_args(torch, create, args):
    from fireredasr2s.fireredasr2.models.module.conformer_encoder import RelPositionalEncoding
    from fireredasr2s.fireredasr2.models.module.transformer_decoder import PositionalEncoding

    def keep_cpu(initializer):
        def initialize(module, *args, **kwargs):
            # The upstream initializer reads a real scalar with .item(). Its
            # CPU buffer is subsequently replaced by the verified checkpoint.
            with torch.device("cpu"):
                initializer(module, *args, **kwargs)
        return initialize

    with patch.object(RelPositionalEncoding, "__init__", keep_cpu(RelPositionalEncoding.__init__)), \
            patch.object(PositionalEncoding, "__init__", keep_cpu(PositionalEncoding.__init__)), torch.device("meta"):
        return create(args)
